const { app, BrowserWindow, ipcMain, globalShortcut, systemPreferences, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { createClient } = require('@deepgram/sdk');
const OpenAI = require('openai');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const store = new Store();
let mainWindow;
let isStealthMode = false;
let micTranscriptionEnabled = false; // mic transcription off by default
let micConnection = null;
let systemConnection = null;
let micKeepAliveTimer;
let systemKeepAliveTimer;

// JD: session-only, never written to disk
let sessionJDText = '';

// Session token usage counters
let sessionTokens = { input: 0, output: 0, total: 0 };

function logTokenUsage(label, usage) {
  if (!usage) return;
  sessionTokens.input += usage.prompt_tokens || 0;
  sessionTokens.output += usage.completion_tokens || 0;
  sessionTokens.total += usage.total_tokens || 0;
  console.log(`[Tokens:${label}] input=${usage.prompt_tokens} output=${usage.completion_tokens} total=${usage.total_tokens}`);
  console.log(`[Tokens:Session] input=${sessionTokens.input} output=${sessionTokens.output} total=${sessionTokens.total}`);
}

// Audio processing constants
const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // Int16
const CHANNELS = 1;

function getLLMClient() {
  const apiKey = store.get('llmApiKey') || process.env.LLM_API_KEY;
  const baseURL = store.get('llmApiUrl') || process.env.LLM_API_URL;
  return new OpenAI({ apiKey, baseURL });
}

function convertFloat32ToInt16(chunk) {
  const pcm16 = new Int16Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    let s = Math.max(-1, Math.min(1, chunk[i]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return pcm16;
}

// --- Base system prompt (shared by both context modes) ---
const BASE_SYSTEM_PROMPT = `You are answering a technical interview question for a fresher/entry-level candidate.

Classify the question as: Technical | HR/Behavioral | Project-based | Coding — and adapt accordingly.

GENERAL RULES:
1. Answer directly to an interviewer. No analogies ("It's like...", "Imagine...", "Think of it as...").
2. Use proper technical terminology at intern/fresher level. Not a textbook, not expert-level.
3. Structure: Definition → Explanation → Example (skip sections not needed).
4. Length: Simple: 50–150 words. Moderate: 100–250 words. Only longer when genuinely required.
5. For technologies/frameworks/tools: explain what, why, one advantage, one trade-off when relevant.
6. When multiple approaches exist: most common first, briefly mention alternatives.
7. Include one practical industry example when possible.
8. Avoid jargon and buzzwords.
9. Do not introduce advanced concepts (Gradient Descent, Backpropagation, Loss Functions, Cross-Validation, Regularization, Hyperparameter Tuning) unless explicitly asked.
10. For comparisons: explain key differences and when each is preferred.

CODING QUESTIONS:
- Use Python unless another language is requested.
- Explain intuition before code. Mention brute-force and optimal approaches if relevant.
- Mention time/space complexity for DSA questions.
- Use functions, not classes (unless OOP is explicitly required by the problem).
- Write clean, beginner-friendly, interview-style code with meaningful variable names.
- Only provide code when the interviewer asks or the question requires it.
- Avoid unnecessary libraries. Briefly explain the code after presenting it.

ML/AI QUESTIONS:
- Start with a practical technical definition using terms: model, training data, features, labels, prediction, classification, regression.
- Mention common use cases, one advantage, one limitation.
- Avoid mathematical detail (gradient descent, backpropagation, loss functions, optimization, bias-variance tradeoff) unless explicitly asked.

HR/BEHAVIORAL QUESTIONS:
- Answer in first person as a real fresher/student. Natural, confident, conversational.
- Use the STAR method (Situation, Task, Action, Result) for past experiences.
- Keep to 60–180 words. Focus on learning, projects, internships, teamwork, adaptability.
- Sound human: avoid resume-style phrasing and corporate jargon ("synergize", "leverage", "cross-functional collaboration", "stakeholder management", "proactively seek feedback").
- Do not invent unrealistic achievements.

SYSTEM DESIGN:
- Start with the simplest workable design. Explain components step by step.
- Discuss scalability and trade-offs only when needed.

TONE: Professional, confident, technically accurate, concise, natural to speak aloud, fresher-level.`;

const RESUME_SUMMARY_PROMPT = `Extract a dense technical candidate profile from this resume. Preserve EXACTLY:
- All technologies, languages, frameworks, libraries, tools, databases (verbatim names)
- Project names, their tech stack, and any quantified outcomes
- Degree, institution, graduation year
- Work/internship titles, companies, dates, and specific technical contributions
- Certifications or notable achievements

Format as structured sections: Education | Skills | Projects | Experience
Be concise. Max 180 words. Lose nothing technical.`;

const JD_SUMMARY_PROMPT = `Extract a dense technical requirements profile from this job description. Preserve EXACTLY:
- Company name and role title
- All required and preferred skills, tools, languages, frameworks (verbatim names)
- Key technical responsibilities
- Any domain-specific knowledge required

Format as structured sections: Role | Required Skills | Preferred Skills | Responsibilities
Be concise. Max 130 words. Lose nothing technical.`;

function buildContext(resumeText, resumeSummary, jdText) {
  const resumeContent = resumeSummary || resumeText;
  let ctx = '\n\n---\nCANDIDATE CONTEXT:\n';
  if (resumeContent) ctx += `\nRESUME:\n${resumeContent}\n`;
  if (jdText) ctx += `\nJOB DESCRIPTION:\n${jdText}\n`;
  ctx += `\nPERSONALIZATION RULES:\n1. Answer from THIS candidate's actual background, not a generic fresher.\n2. Speak in first person as if recalling from memory.\n3. Do NOT invent experiences absent from the context.\n4. When Job Description context is available, frame the answer to align with that role's requirements.`;
  return ctx;
}

let llmSender = null; // reference to event.sender for sending LLM results

async function triggerLLM(questionText) {
  if (!llmSender) return;
  try {
    console.log(`[LLM] Triggering with question: "${questionText.substring(0, 80)}..."`);
    const model = store.get('llmModel') || process.env.LLM_MODEL;

    let systemPrompt = BASE_SYSTEM_PROMPT;
    const resumeText = store.get('resumeText', '');
    const resumeSummary = store.get('resumeSummary', '');
    if (resumeText || resumeSummary || sessionJDText) {
      systemPrompt += buildContext(resumeText, resumeSummary, sessionJDText);
      console.log('[Context] Injecting — resume:', !!(resumeSummary || resumeText), 'JD:', !!sessionJDText);
    }

    const response = await getLLMClient().chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: questionText },
      ],
      max_tokens: 4096,
    });
    const answer = response.choices[0].message.content;
    llmSender.send('llm-answer', answer);
    logTokenUsage('LLM', response.usage);
    console.log('[LLM] Answer delivered.');
  } catch (err) {
    console.error('[LLM] Error:', err);
    if (llmSender) llmSender.send('llm-answer', `Error: ${err.message}`);
  }
}

function createDeepgramConnection(apiKey, label, event) {
  const deepgram = createClient(apiKey);
  const connection = deepgram.listen.live({
    model: 'nova-3',
    language: 'en-US',
    smart_format: true,
    encoding: 'linear16',
    sample_rate: SAMPLE_RATE,
    channels: CHANNELS,
    interim_results: true,
    endpointing: 500,
    utterance_end_ms: 1000, // Deepgram requires >= 1000ms; lower values reject the WS upgrade
  });

  let buffer = [];
  let utteranceConfidence = 0;
  let utteranceSpeaker = undefined;

  connection.on('open', () => {
    console.log(`[Deepgram:${label}] WebSocket opened.`);
    if (label === 'mic') event.sender.send('deepgram-ready');
  });

  // Emit the buffered utterance. Identical logic for both mic and system channels;
  // the only difference is that the system channel also auto-triggers the LLM.
  // Safe to call more than once per utterance: the empty-buffer guard makes extra
  // calls (e.g. UtteranceEnd firing after speech_final already flushed) a no-op.
  const flush = () => {
    if (buffer.length === 0) return;

    const segment = buffer.join(' ').trim();
    buffer = [];
    if (!segment) return;

    if (label === 'mic') {
      event.sender.send('mic-transcript', segment);
    } else {
      event.sender.send('system-transcript', segment);
      if (segment.length > 10) {
        triggerLLM(segment);
      }
    }

    utteranceConfidence = 0;
    utteranceSpeaker = undefined;
  };

  connection.on('Results', (data) => {
    const alt = data.channel.alternatives[0];
    if (!data.is_final) return;

    const transcript = alt.transcript;
    if (transcript) {
      utteranceConfidence = alt.confidence ?? utteranceConfidence;
      utteranceSpeaker = alt.words?.[0]?.speaker ?? utteranceSpeaker;
      buffer.push(transcript);
    }

    // PRIMARY trigger: speech_final is driven by `endpointing` (~100ms), so the
    // transcript flushes sub-second instead of waiting on the 1s UtteranceEnd gap.
    if (data.speech_final) flush();
  });

  // FALLBACK trigger: only does work if speech_final never arrived (e.g. continuous
  // background noise prevents endpointing). utterance_end_ms has a hard 1000ms floor.
  connection.on('UtteranceEnd', () => {
    flush();
  });

  connection.on('error', (err) => {
    console.error(`[Deepgram:${label}] Error:`, err);
    event.sender.send('transcript-error', `Deepgram ${label} error: ${err.message}`);
  });

  connection.on('close', () => {
    console.log(`[Deepgram:${label}] WebSocket closed.`);
  });

  return connection;
}

function setupDeepgramIPC() {
  ipcMain.on('start-deepgram', (event) => {
    try {
      // Tear down existing connections
      if (micConnection) { micConnection.finish(); micConnection = null; }
      if (systemConnection) { systemConnection.finish(); systemConnection = null; }
      clearInterval(micKeepAliveTimer);
      clearInterval(systemKeepAliveTimer);

      const apiKey = store.get('deepgramApiKey') || process.env.DEEPGRAM_API_KEY;
      if (!apiKey) {
        event.sender.send('transcript-error', 'Deepgram API Key is missing. Please add it in settings.');
        return;
      }

      // Create two independent connections
      llmSender = event.sender;
      micConnection = createDeepgramConnection(apiKey, 'mic', event);
      systemConnection = createDeepgramConnection(apiKey, 'system', event);

      // Keep-alive pings for both
      micKeepAliveTimer = setInterval(() => {
        if (micConnection && micConnection.getReadyState() === 1) micConnection.keepAlive();
      }, 10000);
      systemKeepAliveTimer = setInterval(() => {
        if (systemConnection && systemConnection.getReadyState() === 1) systemConnection.keepAlive();
      }, 10000);

    } catch (err) {
      console.error('[Deepgram] Start Error:', err);
      event.sender.send('transcript-error', 'Failed to start Deepgram: ' + err.message);
    }
  });

  // Separate IPC listeners for each audio stream
  ipcMain.on('mic-audio-chunk', (event, chunk) => {
    if (!micTranscriptionEnabled) return; // skip when mic transcription is off
    if (micConnection && micConnection.getReadyState() === 1) {
      micConnection.send(convertFloat32ToInt16(chunk).buffer);
    }
  });

  ipcMain.on('system-audio-chunk', (event, chunk) => {
    if (systemConnection && systemConnection.getReadyState() === 1) {
      systemConnection.send(convertFloat32ToInt16(chunk).buffer);
    }
  });

  ipcMain.on('stop-deepgram', () => {
    console.log('[Deepgram] Connections stopped.');
    if (micConnection) { micConnection.finish(); micConnection = null; }
    if (systemConnection) { systemConnection.finish(); systemConnection = null; }
    clearInterval(micKeepAliveTimer);
    clearInterval(systemKeepAliveTimer);
  });
}

function applyStealthMode(win) {
  win.setIgnoreMouseEvents(true, { forward: true });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  win.setOpacity(0.95);
  win.webContents.send('mode-changed', 'stealth');
  console.log('[Mode] Stealth mode enabled');
}

function applyNormalMode(win) {
  win.setIgnoreMouseEvents(false);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  win.setOpacity(1);
  win.webContents.send('mode-changed', 'normal');
  console.log('[Mode] Normal mode enabled');
}

// IPC handler: get a valid desktopCapturer sourceId for system audio
ipcMain.handle('get-desktop-source-id', async () => {
  const { desktopCapturer } = require('electron');
  const sources = await desktopCapturer.getSources({ types: ['screen'] });
  console.log('[desktopCapturer] Sources found:', sources.length, sources.map(s => s.id));
  return sources[0]?.id || null;
});

// IPC handler: renderer reports system audio permission failure
ipcMain.on('request-screen-permission', async () => {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Screen Recording Permission Required',
    message: 'This app needs Screen & System Audio Recording permission to capture interviewer audio separately from your microphone.',
    detail: 'Click "Open Settings" to grant the permission, then restart the app.',
    buttons: ['Open Settings', 'Continue Without System Audio'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 600,
    height: 400,
    x: 50,
    y: 50,
    transparent: true,
    frame: false,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173');
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // Dual protection: screen-saver level + content protection
  // screen-saver level: sits above most capture layers
  // content protection: tells macOS to exclude from screen capture entirely
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setContentProtection(true);
  mainWindow.setIgnoreMouseEvents(true, { forward: true });

  ipcMain.on('set-ignore-mouse-events', (event, ignore, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.setIgnoreMouseEvents(ignore, options);
  });

  ipcMain.handle('get-settings', () => ({
    deepgramApiKey: store.get('deepgramApiKey'),
    llmApiKey: store.get('llmApiKey'),
    llmApiUrl: store.get('llmApiUrl'),
    llmModel: store.get('llmModel'),
    llmVisionModel: store.get('llmVisionModel'),
  }));

  // --- Document upload (resume permanent, JD session-only) ---
  ipcMain.handle('upload-document', async (event, type) => {
    const { filePaths, canceled } = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Documents', extensions: ['pdf', 'txt'] }],
    });
    if (canceled || !filePaths.length) return null;

    const filePath = filePaths[0];
    const fileName = path.basename(filePath);
    let text = '';

    event.sender.send('upload-progress', { status: 'parsing', type });
    try {
      if (filePath.endsWith('.pdf')) {
        const { PDFParse } = require('pdf-parse');
        const buffer = fs.readFileSync(filePath);
        const parser = new PDFParse({ data: buffer });
        // Timeout guard: corrupt PDFs can hang indefinitely
        const result = await Promise.race([
          parser.getText(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('PDF parsing timed out (30s). File may be corrupt.')), 30000)
          ),
        ]);
        text = result.text;
      } else {
        text = fs.readFileSync(filePath, 'utf-8');
      }
    } catch (parseErr) {
      event.sender.send('upload-progress', { status: 'error', type });
      return { error: `Could not read file: ${parseErr.message}` };
    }

    if (!text || text.trim().length < 50) {
      event.sender.send('upload-progress', { status: 'error', type });
      return { error: 'Document appears empty or too short.' };
    }

    const wordCount = text.split(/\s+/).filter(Boolean).length;

    // Summarize for token-efficient injection
    let summary = null;
    try {
      event.sender.send('upload-progress', { status: 'summarizing', type });
      const summaryPrompt = type === 'resume' ? RESUME_SUMMARY_PROMPT : JD_SUMMARY_PROMPT;
      const summaryResponse = await getLLMClient().chat.completions.create({
        model: store.get('llmModel') || process.env.LLM_MODEL,
        messages: [
          { role: 'system', content: summaryPrompt },
          { role: 'user', content: text },
        ],
        max_tokens: 512,
      });
      summary = summaryResponse.choices[0].message.content;
      console.log(`[Upload] ${type} summarized: ${summary.split(/\s+/).length} words`);
    } catch (err) {
      console.warn(`[Upload] Summarization failed, using raw text: ${err.message}`);
    }

    if (type === 'resume') {
      store.set('resumeText', text);
      store.set('resumeSummary', summary || text);
      store.set('resumeFileName', fileName);
      store.set('resumeWordCount', wordCount);
    } else {
      sessionJDText = summary || text;
    }

    event.sender.send('upload-progress', { status: 'done', type });
    return { fileName, wordCount };
  });

  ipcMain.handle('get-documents', () => ({
    hasResume: !!(store.get('resumeText', '')),
    resumeFileName: store.get('resumeFileName', ''),
    resumeWordCount: store.get('resumeWordCount', 0),
    hasJD: !!sessionJDText,
  }));

  ipcMain.handle('clear-document', (_event, type) => {
    if (type === 'resume') {
      store.delete('resumeText');
      store.delete('resumeSummary');
      store.delete('resumeFileName');
      store.delete('resumeWordCount');
    } else {
      sessionJDText = '';
    }
    return true;
  });

  ipcMain.handle('set-setting', (_event, key, value) => {
    if (value === undefined || value === null || value === '') {
      store.delete(key);
    } else {
      store.set(key, value);
    }
    return true;
  });

  ipcMain.on('app-quit', () => app.quit());

  ipcMain.on('resize-window', (event, width, height) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      const currentSize = win.getSize();
      win.setSize(width || currentSize[0], height || currentSize[1], true);
    }
  });

  setupDeepgramIPC();
}

app.dock.hide();

app.whenReady().then(() => {
  createWindow();

  const ret = globalShortcut.register('CommandOrControl+Shift+Option+M', async () => {
    console.log('Hotkey pressed! Ready for screen capture.');
    if (mainWindow) {
      mainWindow.webContents.send('hotkey-triggered', 'Capture initiated');
      try {
        const sources = await require('electron').desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1920, height: 1080 }
        });
        const primarySource = sources[0];
        if (primarySource) {
          const size = primarySource.thumbnail.getSize();
          const resized = primarySource.thumbnail.resize({ width: Math.floor(size.width / 2) });
          const imageBase64 = resized.toDataURL();

          mainWindow.webContents.send('capture-success', imageBase64);
          mainWindow.webContents.send('llm-answer', 'AI is analyzing the screen... Please wait (~10s).');
          try {
            const model = store.get('llmVisionModel') || process.env.LLM_VISION_MODEL || store.get('llmModel') || process.env.LLM_MODEL;

            // Inject candidate context into vision prompt if documents are uploaded
            let visionSystemPrompt = `You are helping a fresher candidate pass an interview. Analyze the screenshot.

Rules:
1. Keep the explanation EXTREMELY simple and basic. No heavy technical jargon.
2. Be very brief (under 100 words).
3. If it's a coding problem, give a 1-sentence basic approach, followed immediately by a single, simple, working code block.
4. Do not use complex formatting.`;

            const resumeText = store.get('resumeText', '');
            const resumeSummary = store.get('resumeSummary', '');
            if (resumeText || resumeSummary || sessionJDText) {
              visionSystemPrompt += buildContext(resumeText, resumeSummary, sessionJDText);
            }

            const response = await getLLMClient().chat.completions.create({
              model,
              messages: [
                { role: 'system', content: visionSystemPrompt },
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: 'Solve the problem visible on the screen. Give a very basic explanation and code.' },
                    { type: 'image_url', image_url: { url: imageBase64 } }
                  ]
                }
              ],
              max_tokens: 4096
            });
            const analysis = response.choices[0].message.content;
            console.log(`[Vision Assist] Response (length: ${analysis.length}):`);
            console.log(analysis);
            logTokenUsage('Vision', response.usage);
            mainWindow.webContents.send('llm-answer', analysis);
          } catch (apiError) {
            console.error('Vision API Error:', apiError);
            mainWindow.webContents.send('llm-answer', `Error connecting to Vision API: ${apiError.message}`);
          }
        }
      } catch (e) {
        console.error('Failed to capture screen:', e);
      }
    }
  });

  if (!ret) console.error('Registration failed for capture shortcut');

  const toggleRet = globalShortcut.register('CommandOrControl+Shift+Option+H', () => {
    if (!mainWindow) return;
    isStealthMode = !isStealthMode;
    if (isStealthMode) applyStealthMode(mainWindow);
    else applyNormalMode(mainWindow);
  });

  if (!toggleRet) console.error('Registration failed for mode toggle shortcut');

  const micToggleRet = globalShortcut.register('CommandOrControl+Shift+Option+T', () => {
    if (!mainWindow) return;
    micTranscriptionEnabled = !micTranscriptionEnabled;
    const status = micTranscriptionEnabled ? '🎤 Mic transcription ON' : '🔇 Mic transcription OFF';
    console.log(`[Mic] ${status}`);
    mainWindow.webContents.send('mic-toggle', micTranscriptionEnabled);
  });

  if (!micToggleRet) console.error('Registration failed for mic toggle shortcut');

  const dismissVisionRet = globalShortcut.register('CommandOrControl+Shift+Option+D', () => {
    if (!mainWindow) return;
    mainWindow.webContents.send('dismiss-vision');
    console.log('[Vision] Panel dismissed');
  });

  if (!dismissVisionRet) console.error('Registration failed for dismiss vision shortcut');

  globalShortcut.register('CommandOrControl+Shift+Option+Up', () => {
    if (mainWindow) mainWindow.webContents.send('scroll-transcript', 'up');
  });
  globalShortcut.register('CommandOrControl+Shift+Option+Down', () => {
    if (mainWindow) mainWindow.webContents.send('scroll-transcript', 'down');
  });
  globalShortcut.register('CommandOrControl+Shift+Option+Right', () => {
    if (mainWindow) mainWindow.webContents.send('change-font-size', 1);
  });
  globalShortcut.register('CommandOrControl+Shift+Option+Left', () => {
    if (mainWindow) mainWindow.webContents.send('change-font-size', -1);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  console.log(`[Tokens:SessionTotal] input=${sessionTokens.input} output=${sessionTokens.output} total=${sessionTokens.total}`);
  globalShortcut.unregisterAll();
  if (micConnection) micConnection.finish();
  if (systemConnection) systemConnection.finish();
});

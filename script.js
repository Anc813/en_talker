// App State
let chatHistory = [];
let isRecording = false;
let isLlamaOnline = false;
let audioContext = null;
let mediaStream = null;
let scriptProcessor = null;
let audioInput = null;
let audioSamples = [];
let recordStartTime = 0;
let recordTimerInterval = null;
let recognition = null; // Browser Speech Recognition

// DOM Elements
const htmlEl = document.documentElement;
const themeToggleBtn = document.getElementById('theme-toggle');
const settingsBtn = document.getElementById('settings-btn');
const closeSettingsBtn = document.getElementById('close-settings');
const settingsSidebar = document.getElementById('settings-sidebar');
const systemPromptEl = document.getElementById('system-prompt');
const inputModeEl = document.getElementById('input-mode');
const voiceIdEl = document.getElementById('voice-id');
const levelSelectEl = document.getElementById('level-select');
const temperatureEl = document.getElementById('temperature');
const tempValEl = document.getElementById('temp-val');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const clearAllBtn = document.getElementById('clear-all-btn');
const chatWindow = document.getElementById('chat-window');
const recordingVisualizer = document.getElementById('recording-visualizer');
const recordTimerEl = document.getElementById('record-timer');
const micBtn = document.getElementById('mic-btn');
const textInput = document.getElementById('text-input');
const sendBtn = document.getElementById('send-btn');
const modeBadge = document.getElementById('mode-badge');
const handsFreeBtn = document.getElementById('hands-free-btn');
const rawModal = document.getElementById('raw-modal');
const rawContent = document.getElementById('raw-content');
const closeModalBtn = document.getElementById('close-modal-btn');

// Hands-free & PTT State
let isHandsFreeMode = false;
let speakingStarted = false;
let silenceStartTimer = null;

// 1. Theme Configuration
const savedTheme = localStorage.getItem('theme') || 'dark';
htmlEl.setAttribute('data-theme', savedTheme);

themeToggleBtn.addEventListener('click', () => {
    const currentTheme = htmlEl.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    htmlEl.setAttribute('data-theme', newTheme);
    localStorage.setItem('theme', newTheme);
});

// 2. Settings Sidebar Toggle
settingsBtn.addEventListener('click', () => {
    settingsSidebar.classList.add('open');
});

closeSettingsBtn.addEventListener('click', () => {
    settingsSidebar.classList.remove('open');
});

// Close sidebar if clicking outside of it
document.addEventListener('click', (e) => {
    if (!settingsSidebar.contains(e.target) && !settingsBtn.contains(e.target) && settingsSidebar.classList.contains('open')) {
        settingsSidebar.classList.remove('open');
    }
});

// Update temperature label
temperatureEl.addEventListener('input', (e) => {
    tempValEl.textContent = e.target.value;
});

// Update input mode badge
inputModeEl.addEventListener('change', (e) => {
    if (e.target.value === 'speech-recognition') {
        modeBadge.textContent = "Browser Speech-to-Text mode active";
    } else {
        modeBadge.textContent = "Direct Multimodal LLM Audio mode active";
    }
});

// 3. Clear Chat History (button lives in the header, top of the app)
const CHAT_KEY = 'talkerChatHistory';
const WELCOME_HTML = `
    <div class="welcome-message">
        <div class="welcome-icon">🎓</div>
        <h2>Ready to practice English?</h2>
        <p>Speak or type to begin your conversation. Make sure your local Gemma 4 model server is running!</p>
        <div class="command-info">
            <span>Double-click the <code>run_gemma.bat</code> script in this folder to start the LLM.</span>
        </div>
    </div>
`;

function clearAllHistory() {
    if (!confirm("Удалить всю историю диалога? Это действие нельзя отменить.")) return;
    document.querySelectorAll('audio').forEach(a => a.pause());
    chatHistory = [];
    localStorage.removeItem(CHAT_KEY);
    chatWindow.innerHTML = WELCOME_HTML;
    settingsSidebar.classList.remove('open');
}

clearAllBtn.addEventListener('click', clearAllHistory);

function saveChatHistory() {
    localStorage.setItem(CHAT_KEY, JSON.stringify(chatHistory));
}

// Restore persisted history on page load. Each stored assistant entry still
// holds the model's raw JSON reply, so appendMessage can parse and render it
// (including the explanation box) exactly as it did live - only TTS audio
// and reasoning_content are not replayed.
function restoreChatHistory() {
    let stored = [];
    try {
        stored = JSON.parse(localStorage.getItem(CHAT_KEY)) || [];
    } catch (e) {
        stored = [];
    }
    if (!stored.length) return;

    chatHistory = stored;
    document.querySelector('.welcome-message')?.remove();

    chatHistory.forEach(entry => {
        appendMessage(entry.role, entry.content);
    });
}

// 3b. Proficiency Level (CEFR) - injected as the first line of the system
// prompt so it applies live even though the prompt itself is free-text.
const LEVEL_KEY = 'talkerLevel';
const LEVEL_LINE_REGEX = /^Adjust your language for a .*? \(CEFR\) level learner\.\n\n/;

function applyLevelToPrompt(level) {
    const stripped = systemPromptEl.value.replace(LEVEL_LINE_REGEX, '');
    systemPromptEl.value = `Adjust your language for a ${level} (CEFR) level learner.\n\n${stripped}`;
}

levelSelectEl.addEventListener('change', () => {
    applyLevelToPrompt(levelSelectEl.value);
    localStorage.setItem(LEVEL_KEY, levelSelectEl.value);
});

const savedLevel = localStorage.getItem(LEVEL_KEY) || 'B1';
levelSelectEl.value = savedLevel;
applyLevelToPrompt(savedLevel);

// 4. Check Llama Server Status
async function checkLlamaStatus() {
    try {
        const response = await fetch('/api/status');
        const data = await response.json();
        if (data.online) {
            statusDot.className = 'dot online';
            statusText.textContent = 'Gemma 4 Server Online';
            isLlamaOnline = true;
        } else {
            throw new Error();
        }
    } catch (e) {
        statusDot.className = 'dot offline';
        statusText.textContent = 'Gemma 4 Server Offline';
        isLlamaOnline = false;
    }
}
// Initial status check & repeat every 10 seconds
checkLlamaStatus();
setInterval(checkLlamaStatus, 10000);

// 5. Initialize Web Speech Recognition
function initSpeechRecognition() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        console.warn("Web Speech API not supported in this browser.");
        return;
    }
    
    recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = 'en-US'; // Set English for learning practice

    recognition.onstart = () => {
        isRecording = true;
        micBtn.classList.add('recording');
        recordingVisualizer.classList.remove('hidden');
        textInput.value = '';
        textInput.placeholder = 'Listening...';
        startTimer();
    };

    recognition.onresult = (event) => {
        let interimTranscript = '';
        let finalTranscript = '';

        for (let i = event.resultIndex; i < event.results.length; ++i) {
            if (event.results[i].isFinal) {
                finalTranscript += event.results[i][0].transcript;
            } else {
                interimTranscript += event.results[i][0].transcript;
            }
        }
        
        textInput.value = finalTranscript || interimTranscript;
    };

    recognition.onerror = (event) => {
        console.error("Speech recognition error", event.error);
        stopRecordingUI();
    };

    recognition.onend = () => {
        stopRecordingUI();
        textInput.placeholder = 'Type a message or use the microphone...';
        // Auto-focus the input box so user can edit or send
        textInput.focus();
    };
}

// Call on startup
initSpeechRecognition();

// 6. Direct Audio Recording using Web Audio API (WAV output)
async function startAudioRecording() {
    try {
        speakingStarted = false;
        if (silenceStartTimer !== null) {
            clearTimeout(silenceStartTimer);
            silenceStartTimer = null;
        }

        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        
        const inputSampleRate = audioContext.sampleRate;
        const outputSampleRate = 16000; // 16kHz is ideal for models and speech tools
        
        audioInput = audioContext.createMediaStreamSource(mediaStream);
        
        // 2048 sample buffer, 1 input channel, 1 output channel
        scriptProcessor = audioContext.createScriptProcessor(2048, 1, 1);
        
        audioSamples = [];
        speechFramesCount = 0; // Reset speech frame counter
        
        scriptProcessor.onaudioprocess = (e) => {
            const inputBuffer = e.inputBuffer.getChannelData(0);
            // Clone the float samples
            audioSamples.push(new Float32Array(inputBuffer));
            
            // Auto-detect silence if enabled
            if (isHandsFreeMode) {
                detectSilence(inputBuffer);
            }
        };
        
        audioInput.connect(scriptProcessor);
        scriptProcessor.connect(audioContext.destination);
        
        isRecording = true;
        micBtn.classList.add('recording');
        recordingVisualizer.classList.remove('hidden');
        startTimer();
        
    } catch (err) {
        console.error("Error accessing microphone:", err);
        alert("Microphone access is required for voice chat.");
        stopRecordingUI();
    }
}

function stopAudioRecording() {
    if (silenceStartTimer !== null) {
        clearTimeout(silenceStartTimer);
        silenceStartTimer = null;
    }

    if (scriptProcessor) {
        scriptProcessor.disconnect();
        scriptProcessor.onaudioprocess = null;
    }
    if (audioInput) {
        audioInput.disconnect();
    }
    if (audioContext) {
        audioContext.close();
    }
    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
    }
    
    stopRecordingUI();
    
    // Abort sending if we are in Hands-Free mode but the user never actually spoke
    if (isHandsFreeMode && !speakingStarted) {
        console.log("[VAD] Recording stopped, but no speech was detected. Aborting send to LLM.");
        return;
    }
    
    // Process samples
    // Flatten nested Float32Array chunks
    let totalLength = 0;
    for (let chunk of audioSamples) {
        totalLength += chunk.length;
    }
    
    if (totalLength === 0) return;
    
    let flattenedSamples = new Float32Array(totalLength);
    let offset = 0;
    for (let chunk of audioSamples) {
        flattenedSamples.set(chunk, offset);
        offset += chunk.length;
    }
    
    // Downsample to 16kHz
    const nativeSampleRate = audioContext ? audioContext.sampleRate : 48000;
    const downsampled = downsampleBuffer(flattenedSamples, nativeSampleRate, 16000);
    
    // Encode to WAV Blob
    const wavBlob = encodeWAV(downsampled, 16000);
    
    // Send to LLM
    sendVoiceToLLM(wavBlob);
}

// Silence detection utility for hands-free mode
let speechFramesCount = 0;

function detectSilence(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
        sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / samples.length);
    
    // Increased threshold to avoid background noise triggering it
    const SILENCE_RMS_THRESHOLD = 0.03; 
    const SILENCE_DURATION_MS = 2000;
    const MIN_SPEECH_FRAMES = 5; // ~200ms of sustained volume to trigger 'speaking'
    
    if (rms > SILENCE_RMS_THRESHOLD) {
        speechFramesCount++;
        
        // Only trigger 'speakingStarted' if it wasn't a tiny click/pop
        if (!speakingStarted && speechFramesCount >= MIN_SPEECH_FRAMES) {
            speakingStarted = true;
            console.log("[VAD] Voice detected, active recording...");
        }
        
        if (silenceStartTimer !== null) {
            clearTimeout(silenceStartTimer);
            silenceStartTimer = null;
        }
    } else {
        // Reset frame counter if they drop below threshold and haven't officially started speaking yet
        if (!speakingStarted) {
            speechFramesCount = 0;
        }
        
        if (speakingStarted && silenceStartTimer === null) {
            silenceStartTimer = setTimeout(() => {
                console.log("[VAD] Silence timeout reached, auto-sending...");
                stopAudioRecording();
            }, SILENCE_DURATION_MS);
        }
    }
}

// Downsampler utility
function downsampleBuffer(buffer, inputSampleRate, outputSampleRate) {
    if (inputSampleRate === outputSampleRate) {
        return buffer;
    }
    const sampleRateRatio = inputSampleRate / outputSampleRate;
    const newLength = Math.round(buffer.length / sampleRateRatio);
    const result = new Float32Array(newLength);
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < result.length) {
        const nextOffsetBuffer = Math.round((offsetResult + 1) * sampleRateRatio);
        let accum = 0, count = 0;
        for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
            accum += buffer[i];
            count++;
        }
        result[offsetResult] = count > 0 ? accum / count : 0;
        offsetResult++;
        offsetBuffer = nextOffsetBuffer;
    }
    return result;
}

// WAV Encoder utility
function floatTo16BitPCM(output, offset, input) {
    for (let i = 0; i < input.length; i++, offset += 2) {
        let s = Math.max(-1, Math.min(1, input[i]));
        output.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
}
function writeString(view, offset, string) {
    for (let i = 0; i < string.length; i++) {
        view.setUint8(offset + i, string.charCodeAt(i));
    }
}
function encodeWAV(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    
    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, 1, true); // Mono channel
    view.setUint32(24, sampleRate, true); // Sample rate
    view.setUint32(28, sampleRate * 2, true); // Byte rate
    view.setUint16(32, 2, true); // Block align
    view.setUint16(34, 16, true); // Bits per sample
    writeString(view, 36, 'data');
    view.setUint32(40, samples.length * 2, true);
    
    floatTo16BitPCM(view, 44, samples);
    return new Blob([view], { type: 'audio/wav' });
}

// Timer utilities
function startTimer() {
    recordStartTime = Date.now();
    recordTimerEl.textContent = "00:00";
    clearInterval(recordTimerInterval);
    recordTimerInterval = setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordStartTime) / 1000);
        const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
        const secs = String(elapsed % 60).padStart(2, '0');
        recordTimerEl.textContent = `${mins}:${secs}`;
    }, 1000);
}

function stopRecordingUI() {
    isRecording = false;
    micBtn.classList.remove('recording');
    recordingVisualizer.classList.add('hidden');
    clearInterval(recordTimerInterval);
}

// 7. Record Button Click Handler
micBtn.addEventListener('click', () => {
    if (isRecording) {
        if (inputModeEl.value === 'speech-recognition') {
            if (recognition) recognition.stop();
        } else {
            stopAudioRecording();
        }
    } else {
        if (inputModeEl.value === 'speech-recognition') {
            if (recognition) {
                recognition.start();
            } else {
                alert("Speech recognition is not supported in this browser. Please use Chrome/Edge or switch Voice Input Mode to 'Direct Audio Input'.");
            }
        } else {
            startAudioRecording();
        }
    }
});

let lastUserBubble = null;

// Parse Gemma's JSON response
function parseGemmaResponse(responseRaw, reasoningContent = "") {
    let userText = "";
    let thoughts = "";
    let explanation = "";
    let suggestion = "";
    let reply = "";

    try {
        const parsed = JSON.parse(responseRaw);
        userText = (parsed.user_text || "").trim();
        explanation = (parsed.explanation || "").trim();
        suggestion = (parsed.suggestion || "").trim();
        reply = (parsed.model_voice || "").trim();
    } catch (e) {
        console.warn("Failed to parse JSON response, falling back to raw text:", e);
        reply = responseRaw.trim();
    }
    
    // Safety check: if reply contains Cyrillic letters (Russian) and parsing failed or wasn't clean
    const cyrillicPattern = /[\u0400-\u04FF]/;
    if (cyrillicPattern.test(reply)) {
        // If the reply is purely Cyrillic, we probably shouldn't TTS it in English
        // Let's only clear it if we failed to parse JSON (meaning it's a raw fallback)
        try { JSON.parse(responseRaw); } catch(e) { reply = ""; }
    }
    
    // Since we removed thoughts from the JSON output prompt to save tokens,
    // we use reasoningContent (from the model's native reasoning) as our thoughts
    if (!thoughts && reasoningContent) {
        thoughts = reasoningContent.trim();
    }
    
    return { userText, thoughts, explanation, suggestion, reply };
}

// 8. Render Message Bubble
function appendMessage(role, text, reasoningContent = "") {
    // Remove welcome message on first activity
    const welcome = document.querySelector('.welcome-message');
    if (welcome) welcome.remove();

    const bubbleContainer = document.createElement('div');
    bubbleContainer.className = `chat-bubble-container ${role}`;

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';

    const header = document.createElement('div');
    header.className = 'bubble-header';
    header.textContent = role === 'user' ? 'You' : 'Teacher';

    const content = document.createElement('div');
    content.className = 'bubble-content';

    bubble.appendChild(header);
    bubble.appendChild(content);
    bubble.contentElement = content; // Store reference to update text later
    bubble.headerElement = header; // Store reference to attach an inline speech player later
    bubble.container = bubbleContainer; // Store reference for message-deletion controls

    if (role === 'user') {
        lastUserBubble = bubble;
        content.textContent = text;
        addDeleteButtons(header, bubbleContainer);
    } else {
        const rawBtn = document.createElement('button');
        rawBtn.className = 'raw-btn';
        rawBtn.textContent = 'raw';
        rawBtn.title = 'Show raw LLM response';

        rawBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            let rawText = text;
            if (reasoningContent) {
                rawText = `<thought>\n${reasoningContent}\n</thought>\n\n${text}`;
            }
            rawContent.textContent = rawText;
            rawModal.classList.remove('hidden');
        });
        header.appendChild(rawBtn);
        addDeleteButtons(header, bubbleContainer);

        const parsed = parseGemmaResponse(text, reasoningContent);

        // Show English conversational reply
        content.textContent = parsed.reply;

        // Render Russian grammar explanations in a box if present
        if (parsed.explanation) {
            const expBox = document.createElement('div');
            expBox.className = 'explanation-box';
            expBox.innerHTML = `<strong>💡 Совет учителя:</strong><span>${parsed.explanation}</span>`;
            bubble.appendChild(expBox);
        }

        if (parsed.suggestion) {
            const sugBox = document.createElement('div');
            sugBox.className = 'suggestion-box';
            sugBox.innerHTML = `<strong>💬 Можно ответить:</strong><span>${parsed.suggestion}</span>`;
            bubble.appendChild(sugBox);
        }
    }

    bubbleContainer.appendChild(bubble);
    chatWindow.appendChild(bubbleContainer);

    // Auto-scroll
    chatWindow.scrollTop = chatWindow.scrollHeight;

    return bubble;
}

// Adds the two message-management icons to a bubble header:
// - delete only this message
// - delete this message and everything after it
function addDeleteButtons(header, bubbleContainer) {
    const deleteSingleBtn = document.createElement('button');
    deleteSingleBtn.className = 'msg-action-btn delete-single-btn';
    deleteSingleBtn.title = 'Удалить только это сообщение';
    deleteSingleBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
    deleteSingleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteMessage(bubbleContainer, 'single');
    });

    const deleteBelowBtn = document.createElement('button');
    deleteBelowBtn.className = 'msg-action-btn delete-below-btn';
    deleteBelowBtn.title = 'Удалить это сообщение и всё, что после него';
    deleteBelowBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"></path><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"></path></svg>`;
    deleteBelowBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteMessage(bubbleContainer, 'below');
    });

    header.appendChild(deleteSingleBtn);
    header.appendChild(deleteBelowBtn);
}

// Delete a message bubble and keep chatHistory in sync.
// mode 'single' removes only this message; mode 'below' removes this message
// and everything that comes after it. Position is resolved by DOM order at
// click time (not a stored index) so it stays correct regardless of prior
// deletions.
function deleteMessage(bubbleContainer, mode) {
    const containers = Array.from(chatWindow.querySelectorAll('.chat-bubble-container'));
    const pos = containers.indexOf(bubbleContainer);
    if (pos === -1) return;

    const confirmMsg = mode === 'single'
        ? "Удалить это сообщение?"
        : "Удалить это сообщение и все сообщения после него?";
    if (!confirm(confirmMsg)) {
        return;
    }

    // Stop any playing audio to avoid ghost voices
    document.querySelectorAll('audio').forEach(a => a.pause());

    if (mode === 'single') {
        chatHistory.splice(pos, 1);
        bubbleContainer.remove();
    } else {
        chatHistory = chatHistory.slice(0, pos);
        containers.slice(pos).forEach(c => c.remove());
    }
    saveChatHistory();

    console.log(`[Delete] Mode=${mode}, position=${pos}. Remaining history count: ${chatHistory.length}`);
}

// Append visual typing indicator
let typingBubble = null;
function showTypingIndicator() {
    const welcome = document.querySelector('.welcome-message');
    if (welcome) welcome.remove();

    const bubbleContainer = document.createElement('div');
    bubbleContainer.className = 'chat-bubble-container model';
    bubbleContainer.id = 'typing-container';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';

    const header = document.createElement('div');
    header.className = 'bubble-header';
    header.textContent = 'Teacher';

    const indicator = document.createElement('div');
    indicator.className = 'typing-indicator';
    indicator.innerHTML = '<span></span><span></span><span></span>';

    bubble.appendChild(header);
    bubble.appendChild(indicator);
    bubbleContainer.appendChild(bubble);
    chatWindow.appendChild(bubbleContainer);
    chatWindow.scrollTop = chatWindow.scrollHeight;
    
    typingBubble = bubbleContainer;
}

function hideTypingIndicator() {
    if (typingBubble) {
        typingBubble.remove();
        typingBubble = null;
    }
}

// 9. Play speech utility (compact inline controller, sits in the bubble header)
function addSpeechPlayerToBubble(headerElement, audioUrl, autoplay = true) {
    const speechPlayer = document.createElement('div');
    speechPlayer.className = 'speech-player compact';

    const playBtn = document.createElement('button');
    playBtn.className = 'play-btn';
    playBtn.innerHTML = `
        <svg class="play-icon" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
        <svg class="pause-icon" style="display:none;" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>
    `;

    const track = document.createElement('div');
    track.className = 'player-track';

    const progress = document.createElement('div');
    progress.className = 'player-progress';
    track.appendChild(progress);

    const timeEl = document.createElement('span');
    timeEl.className = 'player-time';
    timeEl.textContent = '00:00';

    speechPlayer.appendChild(playBtn);
    speechPlayer.appendChild(track);
    speechPlayer.appendChild(timeEl);

    headerElement.appendChild(speechPlayer);

    const audio = new Audio(audioUrl);
    const playIcon = playBtn.querySelector('.play-icon');
    const pauseIcon = playBtn.querySelector('.pause-icon');

    // Controls
    playBtn.addEventListener('click', () => {
        if (audio.paused) {
            // Pause any other playing audio on the page
            document.querySelectorAll('audio').forEach(otherAudio => {
                if (otherAudio !== audio) {
                    otherAudio.pause();
                }
            });
            audio.play();
        } else {
            audio.pause();
        }
    });

    audio.addEventListener('play', () => {
        playIcon.style.display = 'none';
        pauseIcon.style.display = 'block';
        playBtn.classList.add('playing');
    });

    audio.addEventListener('pause', () => {
        playIcon.style.display = 'block';
        pauseIcon.style.display = 'none';
        playBtn.classList.remove('playing');
    });

    audio.addEventListener('timeupdate', () => {
        if (audio.duration) {
            const percentage = (audio.currentTime / audio.duration) * 100;
            progress.style.width = `${percentage}%`;
            
            const curMin = String(Math.floor(audio.currentTime / 60)).padStart(2, '0');
            const curSec = String(Math.floor(audio.currentTime % 60)).padStart(2, '0');
            timeEl.textContent = `${curMin}:${curSec}`;
        }
    });

    audio.addEventListener('loadedmetadata', () => {
        const durMin = String(Math.floor(audio.duration / 60)).padStart(2, '0');
        const durSec = String(Math.floor(audio.duration % 60)).padStart(2, '0');
        timeEl.textContent = `00:00`;
    });

    audio.addEventListener('ended', () => {
        playIcon.style.display = 'block';
        pauseIcon.style.display = 'none';
        playBtn.classList.remove('playing');
        progress.style.width = '0%';
        timeEl.textContent = '00:00';
        
        // Auto-resume listening for Hands-Free mode
        if (isHandsFreeMode && !isRecording) {
            console.log("[Hands-Free] TTS finished playing. Auto-resuming listening in 500ms...");
            setTimeout(() => {
                if (isHandsFreeMode && !isRecording) {
                    micBtn.click();
                }
            }, 500);
        }
    });

    // Track click scrubbing
    track.addEventListener('click', (e) => {
        const rect = track.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const percentage = clickX / rect.width;
        if (audio.duration) {
            audio.currentTime = percentage * audio.duration;
        }
    });

    if (autoplay) {
        audio.play().catch(e => console.log("Auto-play blocked by browser. Click play button to hear response."));
    }
}

// 10. Generate Kokoro TTS
async function generateTTS(text, bubbleEl) {
    try {
        const cleanText = text.replace(/[*_`#]/g, '').trim();
        if (!cleanText) {
            console.log("[TTS] Cleaned text is empty, skipping speech synthesis.");
            return;
        }
        
        const response = await fetch('/api/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                text: cleanText,
                voice_id: parseInt(voiceIdEl.value, 10)
            })
        });

        if (!response.ok) {
            throw new Error("TTS generation failed");
        }

        const audioBlob = await response.blob();
        const audioUrl = URL.createObjectURL(audioBlob);
        addSpeechPlayerToBubble(bubbleEl.headerElement, audioUrl);
    } catch (err) {
        console.error("Error generating speech:", err);
    }
}

// 11. Send Text Message to LLM
async function sendTextMessage() {
    const text = textInput.value.trim();
    if (!text) return;
    
    textInput.value = '';
    
    // Render user message bubble
    appendMessage('user', text);
    chatHistory.push({ role: 'user', content: text });
    saveChatHistory();

    // Show typing
    showTypingIndicator();
    
    try {
        const response = await fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                messages: chatHistory,
                system_prompt: systemPromptEl.value,
                temperature: parseFloat(temperatureEl.value),
                max_tokens: 1024
            })
        });

        hideTypingIndicator();

        if (!response.ok) {
            const data = await response.json();
            throw new Error(data.detail || "Server returned an error");
        }

        const data = await response.json();
        const msgObj = data.choices[0].message;
        const modelReply = msgObj.content;
        const reasoning = msgObj.reasoning_content || "";
        
        // Append response & trigger TTS
        const bubble = appendMessage('assistant', modelReply, reasoning);
        chatHistory.push({ role: 'assistant', content: modelReply });
        saveChatHistory();

        const parsed = parseGemmaResponse(modelReply, reasoning);
        await generateTTS(parsed.reply, bubble);

    } catch (err) {
        hideTypingIndicator();
        appendMessage('assistant', `⚠️ Error: ${err.message}. Please check if the local Gemma 4 server is active on port 8080.`);
        console.error(err);
    }
}

// 12. Send Raw Voice Message to LLM (Direct Audio Input Multimodal)
async function sendVoiceToLLM(wavBlob) {
    const userBubble = appendMessage('user', '🎙️ (Sending voice...)');
    // Let the user play back exactly what was recorded, in case recognition
    // seems off and they want to check what audio was actually captured.
    addSpeechPlayerToBubble(userBubble.headerElement, URL.createObjectURL(wavBlob), false);
    showTypingIndicator();

    const formData = new FormData();
    formData.append('audio_file', wavBlob, 'user_voice.wav');
    formData.append('system_prompt', systemPromptEl.value);
    formData.append('temperature', parseFloat(temperatureEl.value));
    formData.append('max_tokens', 1024);
    formData.append('history_json', JSON.stringify(chatHistory));
    
    try {
        const response = await fetch('/api/chat-audio', {
            method: 'POST',
            body: formData
        });
        
        hideTypingIndicator();
        
        if (!response.ok) {
            const data = await response.json();
            throw new Error(data.detail || "Server returned an error");
        }
        
        const data = await response.json();
        const msgObj = data.choices[0].message;
        const modelReply = msgObj.content;
        const reasoning = msgObj.reasoning_content || "";
        
        const parsed = parseGemmaResponse(modelReply, reasoning);
        
        // Update user bubble with the transcribed text!
        if (parsed.userText) {
            userBubble.contentElement.textContent = `🎙️ ${parsed.userText}`;
        } else {
            userBubble.contentElement.textContent = '🎙️ (Voice message)';
        }

        // Push the user entry before rendering the assistant bubble so DOM
        // order and chatHistory order stay 1:1 (needed for correct deletion).
        chatHistory.push({ role: 'user', content: parsed.userText || "(Spoken input)" });

        // Append model response & TTS
        const bubble = appendMessage('assistant', modelReply, reasoning);
        chatHistory.push({ role: 'assistant', content: modelReply });
        saveChatHistory();

        await generateTTS(parsed.reply, bubble);
        
    } catch (err) {
        hideTypingIndicator();
        userBubble.contentElement.textContent = '⚠️ (Failed to send voice)';
        appendMessage('assistant', `⚠️ Error in Multimodal mode: ${err.message}. Ensure Gemma 4 is running with '--mmproj' loaded.`);
        console.error(err);
    }
}

// Event Listeners for sending
sendBtn.addEventListener('click', sendTextMessage);
textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        sendTextMessage();
    }
});

// 13. Voice Preview Listener
const previewVoiceBtn = document.getElementById('preview-voice-btn');
let previewAudio = null;

previewVoiceBtn.addEventListener('click', async () => {
    if (previewAudio && !previewAudio.paused) {
        previewAudio.pause();
        return;
    }
    
    previewVoiceBtn.style.opacity = '0.5';
    previewVoiceBtn.title = "Generating preview...";
    
    try {
        const text = "Hello! I am ready to help you practice English. How do I sound?";
        const voiceId = parseInt(voiceIdEl.value, 10);
        
        const response = await fetch('/api/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: text, voice_id: voiceId })
        });
        
        if (!response.ok) throw new Error("TTS failed");
        
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        
        // Stop any currently playing audio
        document.querySelectorAll('audio').forEach(a => a.pause());
        
        previewAudio = new Audio(url);
        previewAudio.addEventListener('play', () => {
            previewVoiceBtn.style.opacity = '1';
            previewVoiceBtn.title = "Pause Preview";
            previewVoiceBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>`;
        });
        
        previewAudio.addEventListener('ended', () => {
            previewVoiceBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
            previewVoiceBtn.title = "Preview Voice";
        });
        
        previewAudio.addEventListener('pause', () => {
            previewVoiceBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
            previewVoiceBtn.title = "Preview Voice";
        });
        
        await previewAudio.play();
    } catch (err) {
        console.error(err);
        previewVoiceBtn.style.opacity = '1';
        previewVoiceBtn.title = "Preview Voice";
        alert("Failed to generate preview. Make sure the backend server is running.");
    }
});

// 14. Hands-Free Mode Toggle
handsFreeBtn.addEventListener('click', () => {
    isHandsFreeMode = !isHandsFreeMode;
    
    if (isHandsFreeMode) {
        handsFreeBtn.classList.add('active');
        console.log("[Hands-Free] Mode ENABLED.");
        
        // If not already recording, start immediately
        if (!isRecording) {
            micBtn.click();
        }
    } else {
        handsFreeBtn.classList.remove('active');
        console.log("[Hands-Free] Mode DISABLED.");
        
        // If currently recording, stop it
        if (isRecording) {
            micBtn.click();
        }
    }
});

// 15. Raw Response Modal Event Listeners
closeModalBtn.addEventListener('click', () => {
    rawModal.classList.add('hidden');
});

rawModal.addEventListener('click', (e) => {
    if (e.target === rawModal) {
        rawModal.classList.add('hidden');
    }
});

window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !rawModal.classList.contains('hidden')) {
        rawModal.classList.add('hidden');
    }
});

// Restore any chat history persisted from a previous session. Called last so
// all let/const bindings it touches (e.g. lastUserBubble) are already
// initialized - calling it earlier hits the temporal dead zone.
restoreChatHistory();

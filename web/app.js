// Wire helpers shared by the page and the fixture tests.
const CustomProtocol = (() => {
    const typecPins = [
        ['A11', 'RX2+'], ['A10', 'RX2-'], ['A08', 'SBU1'], ['A07', 'D-'],
        ['A06', 'D+'], ['B02', 'TX2+'], ['B03', 'TX2-'], ['A03', 'TX1-'],
        ['A02', 'TX1+'], ['B11', 'RX1+'], ['B10', 'RX1-'], ['B06', 'D+'],
        ['B07', 'D-'], ['B08', 'SBU2'], ['A05', 'CC1'], ['B05', 'CC2'],
        ['A04/A09/B04/B09', 'VBUS'],
    ];
    const lightningPins = [
        ['7', 'L1N'], ['6', 'L1P'], ['5', 'PWR'], ['4', 'ID0'],
        ['3', 'L0N'], ['2', 'L0P'], ['8', 'ID1'],
    ];
    const kinds = ['None', 'Type-C', 'Lightning'];
    const states = ['Idle', 'Running', 'Done', 'Aborted'];
    const verdicts = ['OK', 'Open', 'Short', 'Open (bad)', 'Low (bad)'];
    const capabilities = [
        [1, 'lines'], [2, 'diode'], [4, 'settings'], [8, 'ui'],
        [16, 'system'], [32, 'update'], [64, 'boot-entry'], [128, 'sram-load'],
    ];

    function buildPacket(model, cmd, payload = [0], p1 = 0, p2 = 0) {
        const bytes = Uint8Array.from(payload);
        if (bytes.length < 1 || bytes.length > 1280) {
            throw new RangeError('Packet payload must contain 1 to 1280 bytes');
        }
        const packet = new Uint8Array(8 + bytes.length);
        packet.set([0xDA, bytes.length & 0xFF, bytes.length >> 8,
            model, cmd, p1, p2, bytes.reduce((a, b) => a ^ b, 0)]);
        packet.set(bytes, 8);
        return packet;
    }

    function consumeFrames(input) {
        let buffer = input;
        const frames = [];
        while (buffer.length >= 8) {
            if (buffer[0] !== 0xDA) {
                buffer = buffer.slice(1);
                continue;
            }
            const length = buffer[1] | (buffer[2] << 8);
            if (length > 1280) {
                buffer = buffer.slice(1);
                continue;
            }
            if (buffer.length < 8 + length) break;
            const payload = buffer.slice(8, 8 + length);
            if (payload.reduce((a, b) => a ^ b, 0) !== buffer[7]) {
                buffer = buffer.slice(1);
                continue;
            }
            frames.push({
                model: buffer[3], cmd: buffer[4], p1: buffer[5], p2: buffer[6], payload,
            });
            buffer = buffer.slice(8 + length);
        }
        return { frames, rest: buffer };
    }

    function decodeInfo(payload) {
        if (payload.length !== 40 || String.fromCharCode(...payload.slice(0, 4)) !== 'CFW1') {
            return null;
        }
        const identity = String.fromCharCode(...payload.slice(8, 40)).split('\0', 1)[0];
        return {
            protocol: payload[4],
            capabilities: payload[5],
            capabilityNames: capabilities.filter(([bit]) => payload[5] & bit).map(([, name]) => name),
            identity,
        };
    }

    function decodeReading(payload) {
        if (payload.length !== 26) return null;
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const flags = payload[20];
        return {
            vbusV: view.getUint32(0, false) / 1000,
            ibusA: view.getUint32(4, false) / 10000,
            powerW: view.getUint32(8, false) / 1000,
            cc1V: view.getUint16(12, false) / 1000,
            dmV: view.getUint16(14, false) / 1000,
            dpV: view.getUint16(16, false) / 1000,
            cc2V: view.getUint16(18, false) / 1000,
            vbusValid: !!(flags & 1),
            linesValid: !!(flags & 2),
            fastSampling: !!(flags & 4),
            sound: !!(flags & 8),
            diodeMode: !!(flags & 16),
            testRunning: !!(flags & 32),
            detected: kinds[payload[21]] || 'Unknown',
            uptimeMs: view.getUint32(22, false),
        };
    }

    function decodeDiode(payload) {
        if (payload.length < 5 || payload[4] > 17 ||
            (payload[1] === 2 && payload[4] > 7) ||
            payload.length !== 5 + 3 * payload[4]) {
            return null;
        }
        const state = payload[0], kind = payload[1];
        const names = kind === 1 ? typecPins : kind === 2 ? lightningPins : [];
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const pins = [];
        for (let i = 0; i < payload[4]; i++) {
            const verdict = payload[7 + 3 * i];
            const [pin, signal] = names[i] || [String(i), 'Unknown'];
            pins.push({
                pin, signal, voltageV: view.getUint16(5 + 3 * i, false) / 1000,
                verdict: verdicts[verdict] || 'Unknown', good: verdict < 2,
                overLimit: verdict === 1 || verdict === 3,
            });
        }
        return {
            state: states[state] || 'Unknown',
            kind: kinds[kind] || 'Unknown',
            detected: kinds[payload[2]] || 'Unknown',
            portMode: payload[3] === 1 ? 'Diode' : 'Power',
            pins,
        };
    }

    return Object.freeze({ buildPacket, consumeFrames, decodeInfo, decodeReading, decodeDiode });
})();

if (typeof module !== 'undefined' && module.exports) module.exports = CustomProtocol;

if (typeof document !== 'undefined' && document.getElementById('uplot-chart')) {
// UI Elements
const connectBtn = document.getElementById('connect-btn');
const pauseBtn = document.getElementById('pause-btn');
const clearBtn = document.getElementById('clear-btn');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const recordingDuration = document.getElementById('recording-duration');

// Marker Editor Elements
const markerEditor = document.getElementById('marker-editor');
const markerEditorInput = document.getElementById('marker-editor-input');
const markerEditorSave = document.getElementById('marker-editor-save');
const markerEditorCancel = document.getElementById('marker-editor-cancel');
const markerEditorDelete = document.getElementById('marker-editor-delete');

// Konami Code (↑↑↓↓←→←→BA) — toggles the Auto-Annotate button, persisted via localStorage
const KONAMI_SEQUENCE = [
    'ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown',
    'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight',
    'b', 'a',
];
let konamiPos = 0;

// Restore state from previous session
const annotateBtn = document.getElementById('annotate-btn');
if (localStorage.getItem('annotate-unlocked') === '1') {
    annotateBtn.classList.add('konami-unlocked');
}

document.addEventListener('keydown', (e) => {
    konamiPos = (e.key === KONAMI_SEQUENCE[konamiPos]) ? konamiPos + 1 : (e.key === KONAMI_SEQUENCE[0] ? 1 : 0);
    if (konamiPos === KONAMI_SEQUENCE.length) {
        konamiPos = 0;
        const unlocked = annotateBtn.classList.toggle('konami-unlocked');
        localStorage.setItem('annotate-unlocked', unlocked ? '1' : '0');
    }
});

// Web Serial Variables
let port = null;
let reader = null;
let keepReading = false;
let isPaused = false;
let firstPacketReceived = false;
let sendTail = Promise.resolve();

const obsEnabled = new URLSearchParams(location.search).get('obs') === '1';
const overlayState = { status: 'disconnected', sample: null, diode: null, hasDiode: null };
let overlayPending = false;
let overlaySending = false;
let overlayExtendedAt = 0;

function publishOverlay(changes) {
    if (!obsEnabled) return;
    Object.assign(overlayState, changes);
    overlayPending = true;
    if (overlaySending) return;
    overlaySending = true;
    queueMicrotask(sendOverlay);
}

async function sendOverlay() {
    while (overlayPending) {
        overlayPending = false;
        try {
            await fetch('/api/overlay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(overlayState),
                signal: AbortSignal.timeout(1500),
            });
        } catch {
            // The monitor keeps running while the relay is unavailable.
        }
    }
    overlaySending = false;
}

function clearOverlay() {
    overlayExtendedAt = 0;
    publishOverlay({ status: 'disconnected', sample: null, diode: null, hasDiode: null });
}

function publishOverlaySample(voltageV, currentA, powerW, timestamp) {
    if (overlayState.status === 'disconnected' || isPaused) return;
    publishOverlay({ status: 'live', sample: { voltageV, currentA, powerW, timestamp } });
}

if (obsEnabled) {
    publishOverlay();
    setInterval(publishOverlay, 2000);
}

const customProbeBtn = document.getElementById('custom-probe-btn');
const customPanel = document.getElementById('custom-panel');
const customInfoEl = document.getElementById('custom-info');
const customFeedbackEl = document.getElementById('custom-feedback');
const extendedStreamBtn = document.getElementById('ext-stream-btn');
const diodeResultsEl = document.getElementById('diode-results');
let customInfo = null;
let probeTimer = null;
let diodeTimer = null;
let extendedStreamOn = false;
let extendedStreamWanted = false;
let extendedStreamReplies = [];

function customFeedback(message) {
    customFeedbackEl.textContent = message;
}

function customControlsEnabled(enabled) {
    const controls = {
        1: ['ext-refresh-btn', 'ext-stream-btn'],
        2: ['ext-diode-typec', 'ext-diode-lightning', 'ext-diode-results', 'ext-diode-abort', 'ext-power-mode', 'ext-detect-mode'],
        4: ['ext-fast', 'ext-sound', 'ext-settings-save'],
        8: ['ext-page', 'ext-page-go', 'ext-beep'],
    };
    for (const [bit, ids] of Object.entries(controls)) {
        for (const id of ids) {
            document.getElementById(id).disabled = !enabled || !(customInfo.capabilities & Number(bit));
        }
    }
}

function clearCustomState() {
    clearTimeout(probeTimer);
    clearInterval(diodeTimer);
    probeTimer = null;
    diodeTimer = null;
    customInfo = null;
    overlayExtendedAt = 0;
    publishOverlay({ diode: null, hasDiode: null });
    extendedStreamOn = false;
    extendedStreamWanted = false;
    extendedStreamReplies = [];
    extendedStreamBtn.textContent = 'Start extended stream';
    extendedStreamBtn.disabled = true;
    customPanel.hidden = true;
    customPanel.open = false;
    customProbeBtn.textContent = 'Detect Custom';
    customProbeBtn.disabled = !port;
    diodeResultsEl.replaceChildren();
    customFeedback('');
    for (const id of ['ext-vbus', 'ext-ibus', 'ext-power', 'ext-cc1', 'ext-dm',
        'ext-dp', 'ext-cc2', 'ext-detected', 'ext-mode']) {
        document.getElementById(id).textContent = '--';
    }
    document.getElementById('ext-fast').checked = false;
    document.getElementById('ext-sound').checked = false;
}

function setExtendedStreamButton() {
    if (extendedStreamReplies.length) {
        extendedStreamBtn.disabled = true;
        extendedStreamBtn.textContent = extendedStreamWanted ? 'Starting extended stream...' : 'Stopping extended stream...';
    } else {
        extendedStreamBtn.disabled = !customInfo || !(customInfo.capabilities & 1);
        extendedStreamBtn.textContent = extendedStreamOn ? 'Stop extended stream' : 'Start extended stream';
    }
}

async function setExtendedStream(enabled) {
    extendedStreamWanted = enabled;
    extendedStreamReplies.push(enabled);
    setExtendedStreamButton();
    try {
        await sendPacket(0x02, 0x03, enabled ? [1, 0, 200] : [0]);
    } catch (error) {
        extendedStreamReplies = [];
        extendedStreamWanted = extendedStreamOn;
        setExtendedStreamButton();
        throw error;
    }
}

function updateExtendedReading(reading) {
    const value = (id, text) => { document.getElementById(id).textContent = text; };
    value('ext-vbus', reading.vbusValid ? `${reading.vbusV.toFixed(3)} V` : '--');
    value('ext-ibus', reading.vbusValid ? `${reading.ibusA.toFixed(4)} A` : '--');
    value('ext-power', reading.vbusValid ? `${reading.powerW.toFixed(3)} W` : '--');
    for (const [id, volts] of [['ext-cc1', reading.cc1V], ['ext-dm', reading.dmV],
        ['ext-dp', reading.dpV], ['ext-cc2', reading.cc2V]]) {
        value(id, reading.linesValid ? `${volts.toFixed(3)} V` : '--');
    }
    value('ext-detected', reading.detected);
    value('ext-mode', `${reading.diodeMode ? 'Diode' : 'Power'}${reading.testRunning ? ' / Testing' : ''}`);
}

function updateDiodeResults(result) {
    if (overlayState.status !== 'disconnected') publishOverlay({ diode: result });
    diodeResultsEl.replaceChildren();
    const title = document.createElement('p');
    title.textContent = `${result.kind} diode test: ${result.state}. Port: ${result.portMode}. Detected: ${result.detected}.`;
    diodeResultsEl.append(title);
    if (result.pins.length) {
        const table = document.createElement('table');
        const head = document.createElement('tr');
        for (const label of ['Pin', 'Signal', 'Voltage', 'Verdict']) {
            const cell = document.createElement('th');
            cell.textContent = label;
            head.append(cell);
        }
        table.append(head);
        for (const pin of result.pins) {
            const row = document.createElement('tr');
            for (const cellText of [pin.pin, pin.signal,
                pin.overLimit ? 'OL' : `${pin.voltageV.toFixed(3)} V`, pin.verdict]) {
                const cell = document.createElement('td');
                cell.textContent = cellText;
                row.append(cell);
            }
            row.lastChild.className = pin.good ? 'good' : 'bad';
            table.append(row);
        }
        diodeResultsEl.append(table);
    }
    if (result.state !== 'Running') {
        clearInterval(diodeTimer);
        diodeTimer = null;
    }
}

function startDiodePolling() {
    clearInterval(diodeTimer);
    diodeTimer = setInterval(() => {
        if (port && customInfo) sendPacket(0x02, 0x06, [0], 0);
    }, 500);
}

customProbeBtn.addEventListener('click', async () => {
    if (!port) return;
    clearCustomState();
    customProbeBtn.disabled = true;
    customProbeBtn.textContent = 'Probing...';
    probeTimer = setTimeout(() => {
        if (!customInfo) {
            customProbeBtn.disabled = false;
            customProbeBtn.textContent = 'Detect Custom';
            statusText.textContent = 'Connected (stock mode)';
            publishOverlay({ hasDiode: false });
        }
    }, 1500);
    try {
        await sendPacket(0x02, 0x01, [0]);
    } catch (error) {
        clearTimeout(probeTimer);
        customProbeBtn.disabled = false;
        customProbeBtn.textContent = 'Detect Custom';
        statusText.textContent = 'Custom probe failed';
        console.error('Custom probe failed:', error);
    }
});

document.getElementById('ext-refresh-btn').addEventListener('click', () => sendPacket(0x02, 0x02, [0]));
extendedStreamBtn.addEventListener('click', () => {
    setExtendedStream(!extendedStreamWanted).catch(error => {
        customFeedback('Extended stream write failed');
        console.error('Extended stream write failed:', error);
    });
});
document.getElementById('ext-settings-save').addEventListener('click', () => {
    const sampling = document.getElementById('ext-fast').checked ? 1 : 0;
    const sound = document.getElementById('ext-sound').checked ? 1 : 0;
    sendPacket(0x02, 0x04, [sampling, sound], 1);
});
for (const [id, p1] of [['ext-diode-typec', 1], ['ext-diode-lightning', 2]]) {
    document.getElementById(id).addEventListener('click', () => {
        customFeedback('Starting diode test...');
        sendPacket(0x02, 0x06, [0], p1);
    });
}
for (const [id, p1] of [['ext-diode-results', 0], ['ext-diode-abort', 3],
    ['ext-power-mode', 4], ['ext-detect-mode', 5]]) {
    document.getElementById(id).addEventListener('click', () => sendPacket(0x02, 0x06, [0], p1));
}
document.getElementById('ext-page-go').addEventListener('click', () => {
    sendPacket(0x02, 0x07, [Number(document.getElementById('ext-page').value)], 1);
});
document.getElementById('ext-beep').addEventListener('click', () => sendPacket(0x02, 0x07, [0], 2));

// Statistics & History
let vMax = 0, vMin = 99.0, vSum = 0;
let iMax = 0, iMin = 99.0, iSum = 0;
let sampleCount = 0;

// CSV Logging
const csvBtn = document.getElementById('csv-btn');
const csvInput = document.getElementById('csv-input');
const loadCsvBtn = document.getElementById('load-csv-btn');
let csvData = ["Time(s),Voltage(V),Current(A),Power(W),Marker"];
let startTimeMs = 0;

// Markers
let markers = [];
let editingMarker = null; // Reference to the marker currently being edited
let newMarkerTime = null; // Time for a newly placed marker that hasn't been saved yet

// uPlot Setup
let uplotChart;
let data = [
    [], // X Axis (Time)
    [], // Y1 (Voltage)
    [], // Y2 (Current)
];

// State for auto-scrolling
let isAutoScrolling = true;
let currentWindow = 10; // Default 10 seconds wide

// uPlot Wheel Zoom Plugin
function wheelZoomPlugin() {
    const factor = 0.75;
    let xMin, xMax;

    function clamp(nRange, nMin, nMax, fRange, fMin, fMax) {
        if (nRange > fRange) {
            nMin = fMin;
            nMax = fMax;
        } else if (nMin < fMin) {
            nMin = fMin;
            nMax = fMin + nRange;
        } else if (nMax > fMax) {
            nMax = fMax;
            nMin = fMax - nRange;
        }
        return [nMin, nMax];
    }

    return {
        hooks: {
            ready: u => {
                xMin = u.scales.x.min;
                xMax = u.scales.x.max;

                let over = u.over;
                let rect = over.getBoundingClientRect();

                // wheel drag pan
                over.addEventListener("mousedown", e => {
                    if (e.button === 0) { // left click drag
                        let srcLeft = e.clientX;
                        let xMin0 = u.scales.x.min;
                        let xMax0 = u.scales.x.max;

                        let drag = e => {
                            isAutoScrolling = false; // Disable auto-scroll on pan
                            document.getElementById('uplot-chart').classList.add('interacting');

                            let dx = e.clientX - srcLeft;
                            let dxSc = dx / rect.width * (xMax0 - xMin0);
                            u.setScale("x", { min: xMin0 - dxSc, max: xMax0 - dxSc });
                        };

                        let drop = e => {
                            document.removeEventListener("mousemove", drag);
                            document.removeEventListener("mouseup", drop);
                            document.getElementById('uplot-chart').classList.remove('interacting');

                            // Check if snapped back to live edge
                            if (data[0].length > 0) {
                                let latestTime = data[0][data[0].length - 1];
                                if (u.scales.x.max >= latestTime - 0.5) {
                                    isAutoScrolling = true;
                                    currentWindow = u.scales.x.max - u.scales.x.min;
                                }
                            }
                        };

                        document.addEventListener("mousemove", drag);
                        document.addEventListener("mouseup", drop);
                    }
                });

                // wheel scroll zoom, horizontal wheel scrolls the trace sideways
                over.addEventListener("wheel", e => {
                    e.preventDefault();

                    let oxRange = u.scales.x.max - u.scales.x.min;
                    // `rect` above is captured once when the plugin is ready, so it
                    // is stale after a window resize. Measure now.
                    let liveRect = over.getBoundingClientRect();

                    // Horizontal wheel (or shift+wheel) pans instead of zooming.
                    //
                    // This must be handled before the zoom below. A mouse with a
                    // horizontal scroll wheel sends deltaY === 0, so `e.deltaY < 0`
                    // is false and every horizontal tick took the zoom-out branch.
                    // Nothing bounds nxRange, so the chart zoomed out indefinitely.
                    let dx = e.shiftKey ? (e.deltaY || e.deltaX) : e.deltaX;
                    if (Math.abs(dx) > Math.abs(e.shiftKey ? 0 : e.deltaY)) {
                        if (!dx) return;
                        isAutoScrolling = false;
                        let shift = dx / liveRect.width * oxRange;
                        let pxMin = u.scales.x.min + shift;
                        let pxMax = u.scales.x.max + shift;
                        u.batch(() => {
                            u.setScale("x", { min: pxMin, max: pxMax });
                        });
                        // Snapped back to the live edge? Resume following.
                        if (data[0].length > 0 && pxMax >= data[0][data[0].length - 1]) {
                            isAutoScrolling = true;
                        }
                        return;
                    }

                    // No vertical component means there is nothing to zoom.
                    if (!e.deltaY) return;

                    isAutoScrolling = false; // Disable auto-scroll on zoom

                    let { left, top } = u.cursor;
                    let leftPct = left / rect.width;
                    let btmPct = 1 - top / rect.height;
                    let xVal = u.posToVal(left, "x");
                    let yVal = u.posToVal(top, "y_v");
                    let oyRange = u.scales.y_v.max - u.scales.y_v.min;

                    let nxRange = e.deltaY < 0 ? oxRange * factor : oxRange / factor;
                    let nxMin = xVal - leftPct * nxRange;
                    let nxMax = nxMin + nxRange;

                    // Enforce minimum zoom window to prevent crash
                    if (nxRange > 0.1) {
                        currentWindow = nxRange; // Update window size for later auto scroll
                        u.batch(() => {
                            u.setScale("x", { min: nxMin, max: nxMax });
                        });
                    }

                    // Check if zoomed out to live edge
                    if (data[0].length > 0) {
                        let latestTime = data[0][data[0].length - 1];
                        if (nxMax >= latestTime) {
                            isAutoScrolling = true;
                        }
                    }
                });
            }
        }
    };
}

// uPlot Tooltip Plugin
function tooltipPlugin() {
    let tooltip;

    return {
        hooks: {
            ready: u => {
                let over = u.over;
                tooltip = document.createElement("div");
                tooltip.className = "u-tooltip";
                over.appendChild(tooltip); // Append directly to the overlay layer for precise absolute positioning

                // Hide tooltip when mouse leaves the chart
                over.addEventListener("mouseleave", () => {
                    tooltip.classList.remove("visible");
                });

                // Show tooltip when mouse enters
                over.addEventListener("mouseenter", () => {
                    tooltip.classList.add("visible");
                });
            },
            setCursor: u => {
                if (!tooltip) return;

                const { left, top, idx } = u.cursor;

                if (idx === null || left < 0 || top < 0) {
                    tooltip.classList.remove("visible");
                    return;
                }

                tooltip.classList.add("visible");

                // Get values at hovered index
                let time = u.data[0][idx];
                let v = u.data[1][idx];
                let i = u.data[2][idx];

                // Build Tooltip HTML
                tooltip.innerHTML = `
                    <div class="u-tooltip-time">${time.toFixed(3)}s</div>
                    <div class="u-tooltip-row">
                        <span>Voltage:</span> <span class="u-tooltip-val-v">${v != null ? v.toFixed(3) + ' V' : '-'}</span>
                    </div>
                    <div class="u-tooltip-row">
                        <span>Current:</span> <span class="u-tooltip-val-i">${i != null ? i.toFixed(3) + ' A' : '-'}</span>
                    </div>
                `;

                // Position the tooltip near the cursor
                let overRect = u.over.getBoundingClientRect();
                let tooltipRect = tooltip.getBoundingClientRect();

                let tx = left + 15; // Offset from cursor
                let ty = top + 15;

                // Keep on screen relative to overlay box
                if (tx + tooltipRect.width > overRect.width) tx = left - tooltipRect.width - 15;
                if (ty + tooltipRect.height > overRect.height) ty = top - tooltipRect.height - 15;

                tooltip.style.left = tx + "px";
                tooltip.style.top = ty + "px";
            }
        }
    };
}

// Click Handler for Marker Toggling
function markerClickPlugin() {
    return {
        hooks: {
            ready: u => {
                u.over.addEventListener("mouseup", e => {
                    // Only left click
                    if (e.button !== 0) return;

                    // Prevent if we just finished panning
                    if (e.target.closest('#uplot-chart.interacting')) return;

                    let rect = u.over.getBoundingClientRect();
                    let left = e.clientX - rect.left;
                    let top = e.clientY - rect.top;

                    // Convert pixel position to data time
                    let timeVal = u.posToVal(left, 'x');

                    if (timeVal == null || isNaN(timeVal)) return;

                    // Check if we clicked near an existing marker
                    // Define a tolerance in pixels (e.g., 10px) converted to time.
                    //
                    // Derive it from the scale rather than differencing posToVal:
                    // when the plot area is degenerate (zero width, which happens
                    // if the chart is laid out before it has a size) that
                    // difference comes out negative, and every `<= timeTolerance`
                    // test then fails silently, so clicking an existing marker
                    // creates a duplicate instead of editing it.
                    let pxTolerance = 10;
                    let xRange = u.scales.x.max - u.scales.x.min;
                    let timeTolerance = rect.width > 0
                        ? Math.abs(pxTolerance / rect.width * xRange)
                        : 0;

                    let foundMarker = null;
                    for (let m of markers) {
                        if (Math.abs(m.time - timeVal) <= timeTolerance) {
                            foundMarker = m;
                            break;
                        }
                    }

                    // Position the editor popup near the click, clamped to stay inside the viewport
                    markerEditor.classList.remove('hidden');
                    const edW = markerEditor.offsetWidth;
                    const edH = markerEditor.offsetHeight;
                    const margin = 8;
                    const rawLeft = e.clientX + 10;
                    const rawTop = e.clientY + 10;
                    markerEditor.style.left = Math.min(rawLeft, window.innerWidth - edW - margin) + 'px';
                    markerEditor.style.top = Math.min(rawTop, window.innerHeight - edH - margin) + 'px';

                    if (foundMarker) {
                        // Edit existing
                        editingMarker = foundMarker;
                        newMarkerTime = null;
                        markerEditorInput.value = foundMarker.label;
                        markerEditorDelete.style.display = 'inline-block';
                    } else {
                        // Create new
                        editingMarker = null;
                        newMarkerTime = timeVal;
                        markerEditorInput.value = '';
                        markerEditorDelete.style.display = 'none';
                    }

                    markerEditorInput.focus();
                });
            }
        }
    };
}

// Marker canvas draw colors
const MARKER_COLOR = 'rgba(0, 255, 255, 0.9)';
const MARKER_LINE_COLOR = 'rgba(0, 255, 255, 0.5)';
const MARKER_LABEL_BG = 'rgba(0, 0, 0, 0.7)';
const MARKER_AUTO_COLOR = 'rgba(255, 140, 0, 0.9)';
const MARKER_AUTO_LINE_COLOR = 'rgba(255, 140, 0, 0.5)';

// uPlot Drawing Hook for Markers
function drawMarkersHook() {
    return {
        hooks: {
            draw: u => {
                let ctx = u.ctx;
                let { left, top, width, height } = u.bbox;

                ctx.save();
                ctx.beginPath();
                ctx.rect(left, top, width, height);
                ctx.clip();

                ctx.lineWidth = 1;
                ctx.textAlign = "center";
                ctx.textBaseline = "bottom";
                ctx.font = "10px sans-serif";

                for (let i = 0; i < markers.length; i++) {
                    let m = markers[i];
                    let mColor = m.auto ? MARKER_AUTO_COLOR : MARKER_COLOR;
                    let mLineColor = m.auto ? MARKER_AUTO_LINE_COLOR : MARKER_LINE_COLOR;

                    // Only draw if within current view
                    if (m.time >= u.scales.x.min && m.time <= u.scales.x.max) {
                        let cx = Math.round(u.valToPos(m.time, 'x', true));

                        // Draw vertical line
                        ctx.strokeStyle = mLineColor;
                        ctx.beginPath();
                        ctx.moveTo(cx, top);
                        ctx.lineTo(cx, top + height);
                        ctx.stroke();

                        // Draw label background
                        let textWidth = ctx.measureText(m.label).width;
                        ctx.fillStyle = MARKER_LABEL_BG;
                        ctx.fillRect(cx - textWidth / 2 - 2, top, textWidth + 4, 14);

                        // Draw text
                        ctx.fillStyle = mColor;
                        ctx.fillText(m.label, cx, top + 13);
                    }
                }

                ctx.restore();
            }
        }
    };
}


function hideMarkerEditor() {
    markerEditor.classList.add('hidden');
    editingMarker = null;
    newMarkerTime = null;
}

markerEditorSave.addEventListener('click', () => {
    let text = markerEditorInput.value.trim();
    if (!text) {
        hideMarkerEditor();
        return;
    }

    if (editingMarker) {
        // Update existing marker
        let oldText = editingMarker.label;
        editingMarker.label = text;

        // Also update in CSV data if it exists
        // Find the closest point in data and its index
        let dataIdx = -1;
        let minDiff = Infinity;
        for (let i = 0; i < data[0].length; i++) {
            let diff = Math.abs(data[0][i] - editingMarker.time);
            if (diff < minDiff) { minDiff = diff; dataIdx = i; }
        }

        // CSV offset is dataIdx + 1 (header row)
        if (dataIdx >= 0 && dataIdx + 1 < csvData.length) {
            let targetRow = csvData[dataIdx + 1];
            // Very naive replacement for the exact text (might be better to re-split and join)
            // For a robust implementation, assume the marker is at the end or split by comma/pipe
            csvData[dataIdx + 1] = targetRow.replace(oldText, text);
        }
    } else if (newMarkerTime !== null) {
        // Create new marker
        markers.push({ time: newMarkerTime, label: text });

        // Add to CSV
        let dataIdx = -1;
        let minDiff = Infinity;
        for (let i = 0; i < data[0].length; i++) {
            let diff = Math.abs(data[0][i] - newMarkerTime);
            if (diff < minDiff) { minDiff = diff; dataIdx = i; }
        }

        if (dataIdx >= 0 && dataIdx + 1 < csvData.length) {
            let targetRow = csvData[dataIdx + 1];
            let parts = targetRow.split(',');
            if (parts.length === 4) {
                csvData[dataIdx + 1] = targetRow + `,${text}`;
            } else if (parts.length > 4) {
                csvData[dataIdx + 1] = targetRow + `|${text}`;
            }
        }
    }

    hideMarkerEditor();
    if (uplotChart) uplotChart.redraw();
});

markerEditorDelete.addEventListener('click', () => {
    if (editingMarker) {
        // Remove from array
        markers = markers.filter(m => m !== editingMarker);

        // Remove from CSV
        let dataIdx = -1;
        let minDiff = Infinity;
        for (let i = 0; i < data[0].length; i++) {
            let diff = Math.abs(data[0][i] - editingMarker.time);
            if (diff < minDiff) { minDiff = diff; dataIdx = i; }
        }

        if (dataIdx >= 0 && dataIdx + 1 < csvData.length) {
            let targetRow = csvData[dataIdx + 1];
            // If it ends with `,Label`, we might strip it, but it gets complex with pipes.
            // Simple version: replace explicitly
            let newRow = targetRow.replace(`,${editingMarker.label}`, '').replace(`|${editingMarker.label}`, '');
            csvData[dataIdx + 1] = newRow;
        }
    }
    hideMarkerEditor();
    if (uplotChart) uplotChart.redraw();
});

markerEditorCancel.addEventListener('click', hideMarkerEditor);

// Close marker editor if pressing Escape, or Enter to save
markerEditorInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        markerEditorSave.click();
    } else if (e.key === 'Escape') {
        e.preventDefault();
        hideMarkerEditor();
    }
});

// Close when clicking outside marker editor
document.addEventListener('mousedown', (e) => {
    if (!markerEditor.classList.contains('hidden') && !markerEditor.contains(e.target) && !e.target.closest('.u-over')) {
        hideMarkerEditor();
    }
});

// ----------------------------------------------------

function initPlot() {
    const opts = {
        title: "Live Monitoring",
        width: document.getElementById('uplot-chart').clientWidth,
        height: document.getElementById('uplot-chart').clientHeight,
        plugins: [wheelZoomPlugin(), tooltipPlugin(), drawMarkersHook(), markerClickPlugin()],
        cursor: {
            sync: { key: "foo" },
            drag: { x: false, y: false } // disable default drag to select zoom
        },
        scales: {
            x: {
                time: false,
                range: (u, min, max) => {
                    if (u.data[0].length === 0) return [0, currentWindow];
                    return [min, max];
                }
            },
            y_v: { auto: true, range: (u, min, max) => [0, isNaN(max) || max === null ? 5 : Math.max(5, max * 1.1)] },
            y_i: { auto: true, range: (u, min, max) => [0, isNaN(max) || max === null ? 1 : Math.max(1, max * 1.1)] }
        },
        axes: [
            {
                scale: 'x',
                label: "Time (s)",
                stroke: "#c0c0c0",
                grid: { show: true, stroke: "rgba(255,255,255,0.1)" },
                space: 50,
                size: 40,
                values: (u, vals) => vals.map(v => v.toFixed(1) + "s")
            },
            {
                scale: 'y_v',
                label: "Voltage (V)",
                stroke: "#00ff55",
                grid: { show: true, stroke: "rgba(255,255,255,0.1)" },
                values: (u, vals) => vals.map(v => v.toFixed(2))
            },
            {
                scale: 'y_i',
                label: "Current (A)",
                stroke: "#ffcc00",
                side: 1,
                grid: { show: false },
                values: (u, vals) => vals.map(v => v.toFixed(3))
            }
        ],
        series: [
            { value: (u, v) => v == null ? "-" : v.toFixed(2) + "s" },
            { label: "Voltage", scale: "y_v", stroke: "#00ff55", width: 2, points: { show: false }, value: (u, v) => v == null ? "-" : v.toFixed(3) + " V" },
            { label: "Current", scale: "y_i", stroke: "#ffcc00", width: 2, points: { show: false }, value: (u, v) => v == null ? "-" : v.toFixed(3) + " A" }
        ],
        padding: [10, 20, 30, 10] // [top, right, bottom, left] 30px bottom for labels
    };

    let container = document.getElementById('uplot-chart');
    container.innerHTML = "";
    uplotChart = new uPlot(opts, data, container);
}

function resizePlot() {
    if (uplotChart) {
        uplotChart.setSize({
            width: document.getElementById('uplot-chart').clientWidth,
            height: document.getElementById('uplot-chart').clientHeight
        });
    }
}
window.addEventListener('resize', resizePlot);
customPanel.addEventListener('toggle', () => requestAnimationFrame(resizePlot));
// Init on load
setTimeout(initPlot, 100);

// Demo Data Generation
const demoBtn = document.getElementById('demo-btn');
demoBtn.addEventListener('click', () => {
    // Generate 30 seconds of realistic USB trace at 100Hz
    let t = 0;
    vMax = 0; vMin = 99.0; iMax = 0; iMin = 99.0;
    vSum = 0; iSum = 0; sampleCount = 0;
    data = [[], [], []];
    markers = [];

    let baseV = 5.08;
    let baseI = 0.02;

    for (let i = 0; i < 3000; i++) {
        t += 0.01;
        let v = baseV + (Math.random() * 0.02 - 0.01);
        let curr = baseI + (Math.random() * 0.01 - 0.005);

        // Simulate a device plugging in and pulling current in stages
        if (t > 2 && t < 5) {
            curr += 0.25; // Handshake
            v -= 0.1;
        } else if (t >= 5 && t < 15) {
            // Charging phase
            curr += 1.2 + Math.sin(t * 5) * 0.05;
            v -= 0.35 + Math.random() * 0.02;
        } else if (t >= 15 && t < 20) {
            // Heavy draw pulse
            curr += (Math.sin(t * 10) > 0 ? 2.5 : 0.5);
            v -= (Math.sin(t * 10) > 0 ? 0.8 : 0.15);
        } else if (t >= 20 && t < 28) {
            // Screen on, idle
            curr += 0.8;
            v -= 0.2;
        }

        data[0].push(t);
        data[1].push(v);
        data[2].push(curr);

        // Update stats including avg accumulators
        if (v > vMax) vMax = v;
        if (v < vMin) vMin = v;
        if (curr > iMax) iMax = curr;
        if (curr < iMin) iMin = curr;
        vSum += v; iSum += curr; sampleCount++;
    }

    // Set UI limits
    document.getElementById('v-max').innerText = vMax.toFixed(3);
    document.getElementById('v-min').innerText = vMin.toFixed(3);
    document.getElementById('v-avg').innerText = (vSum / sampleCount).toFixed(3);
    document.getElementById('i-max').innerText = iMax.toFixed(3);
    document.getElementById('i-min').innerText = iMin.toFixed(3);
    document.getElementById('i-avg').innerText = (iSum / sampleCount).toFixed(3);

    // Set last values to labels
    let lastV = data[1][data[1].length - 1];
    let lastI = data[2][data[2].length - 1];
    document.getElementById('val-v').innerText = lastV.toFixed(3);
    document.getElementById('val-i').innerText = lastI.toFixed(3);
    document.getElementById('val-p').innerText = (lastV * lastI).toFixed(3);

    startTimeMs = Date.now() - (t * 1000); // Fake start time for continuity if desired

    clearBtn.disabled = false;

    if (uplotChart) {
        isAutoScrolling = false;
        uplotChart.setData(data);   // auto-range first
        uplotChart.setScale('x', { min: 0, max: 30 }); // then pin to full view
    }


});

// CSV Load Functionality
function processCsvText(text) {
    const lines = text.split('\n');

    if (lines.length < 2) return; // Needs header + at least 1 data row

    // Reset state
    data = [[], [], []];
    markers = [];
    csvData = ["Time(s),Voltage(V),Current(A),Power(W),Marker"];
    vMax = 0; vMin = 99.0; iMax = 0; iMin = 99.0;
    vSum = 0; iSum = 0; sampleCount = 0;

    // Skip header line (index 0)
    for (let i = 1; i < lines.length; i++) {
        let line = lines[i].trim();
        if (!line) continue;

        let parts = [];
        let currentLine = line;

        // Extract the first 4 columns (t, v, curr, power)
        for (let c = 0; c < 4; c++) {
            let commaIdx = currentLine.indexOf(',');
            if (commaIdx !== -1) {
                parts.push(currentLine.substring(0, commaIdx));
                currentLine = currentLine.substring(commaIdx + 1);
            } else {
                parts.push(currentLine);
                currentLine = "";
                break;
            }
        }

        // Anything left is the marker text
        if (currentLine.length > 0) {
            parts.push(currentLine);
        }

        if (parts.length >= 4) {
            let t = parseFloat(parts[0]);
            let v = parseFloat(parts[1]);
            let curr = parseFloat(parts[2]);

            if (isNaN(t) || isNaN(v) || isNaN(curr)) continue;

            data[0].push(t);
            data[1].push(v);
            data[2].push(curr);
            csvData.push(line); // Preserve exact line for exporting again

            // Parse markers if present
            if (parts.length >= 5 && parts[4]) {
                let markerText = parts[4].replace(/^\|/, ''); // Support pipe fallback if used
                if (markerText) {
                    markers.push({ time: t, label: markerText });
                }
            }

            // Update stats
            if (v > vMax) vMax = v;
            if (v < vMin) vMin = v;
            if (curr > iMax) iMax = curr;
            if (curr < iMin) iMin = curr;
            vSum += v; iSum += curr; sampleCount++;
        }
    }

    // Update UI
    document.getElementById('v-max').innerText = vMax.toFixed(3);
    document.getElementById('v-min').innerText = vMin.toFixed(3);
    document.getElementById('v-avg').innerText = sampleCount > 0 ? (vSum / sampleCount).toFixed(3) : '0.000';
    document.getElementById('i-max').innerText = iMax.toFixed(3);
    document.getElementById('i-min').innerText = iMin.toFixed(3);
    document.getElementById('i-avg').innerText = sampleCount > 0 ? (iSum / sampleCount).toFixed(3) : '0.000';

    if (data[0].length > 0) {
        let lastV = data[1][data[1].length - 1];
        let lastI = data[2][data[2].length - 1];
        document.getElementById('val-v').innerText = lastV.toFixed(3);
        document.getElementById('val-i').innerText = lastI.toFixed(3);
        document.getElementById('val-p').innerText = (lastV * lastI).toFixed(3);

        if (uplotChart) {
            uplotChart.setScale('x', { min: data[0][0], max: data[0][data[0].length - 1] });
            isAutoScrolling = false;
            uplotChart.setData(data, false);
        }
    }

    // Enable CSV and Clear buttons
    csvBtn.disabled = false;
    csvBtn.innerText = `Download CSV (${csvData.length - 1})`;
    clearBtn.disabled = false;

    // Reset input so the same file can be reloaded if needed
    csvInput.value = '';
}

function handleCsvFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
        processCsvText(event.target.result);
    };
    reader.readAsText(file);
}

loadCsvBtn.addEventListener('click', () => {
    csvInput.click();
});

csvInput.addEventListener('change', (e) => {
    handleCsvFile(e.target.files[0]);
});

// Drag and Drop Overlay Logic
const dragOverlay = document.getElementById('drag-overlay');

document.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.types.includes('Files')) {
        dragOverlay.classList.remove('hidden');
        dragOverlay.classList.add('drag-active');
    }
});

document.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // If the drag leaves the window (clientX/Y = 0)
    if (e.clientX === 0 && e.clientY === 0) {
        dragOverlay.classList.remove('drag-active');
        dragOverlay.classList.add('hidden');
    }
});

document.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragOverlay.classList.remove('drag-active');
    dragOverlay.classList.add('hidden');

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const file = e.dataTransfer.files[0];
        if (file.name.toLowerCase().endsWith('.csv') || file.type === 'text/csv' || file.type === 'application/vnd.ms-excel') {
            handleCsvFile(file);
        }
    }
});

// Recording duration ticker
let _durationInterval = null;
function startDurationTicker() {
    _durationInterval = setInterval(() => {
        const sec = Math.floor((Date.now() - startTimeMs) / 1000);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        recordingDuration.textContent = `● ${m}m ${s.toString().padStart(2, '0')}s`;
    }, 1000);
}
function stopDurationTicker() {
    clearInterval(_durationInterval);
    recordingDuration.textContent = '';
}

// Send a packet to the device
function sendPacket(model, cmd, payload, p1 = 0, p2 = 0) {
    const pkt = CustomProtocol.buildPacket(model, cmd, payload, p1, p2);
    const targetPort = port;
    sendTail = sendTail.catch(() => {}).then(async () => {
        if (!targetPort || targetPort !== port || !targetPort.writable) return;
        const writer = targetPort.writable.getWriter();
        try { await writer.write(pkt); }
        finally { writer.releaseLock(); }
    });
    return sendTail;
}

connectBtn.addEventListener('click', async () => {
    if (port) {
        await disconnect();
    } else {
        await connect();
    }
});

let pauseStartMs = 0;
let pausedExtendedStream = false;

pauseBtn.addEventListener('click', async () => {
    if (!port) return;
    if (isPaused) {
        // Resume: shift the time origin forward by the pause duration
        // so the chart and CSV continue seamlessly with no gap
        startTimeMs += Date.now() - pauseStartMs;
        await sendPacket(0x04, 0x05, [0x00]);   // stream enable
        if (pausedExtendedStream && customInfo) await setExtendedStream(true);
        pausedExtendedStream = false;
        isPaused = false;
        pauseBtn.textContent = 'Pause';
        startDurationTicker();
    } else {
        await sendPacket(0x04, 0x05, [0x01]);   // stream disable
        pausedExtendedStream = extendedStreamOn || extendedStreamWanted;
        if (pausedExtendedStream) await setExtendedStream(false);
        isPaused = true;
        publishOverlay({ status: 'waiting' });
        pauseStartMs = Date.now();
        pauseBtn.textContent = 'Resume';
        stopDurationTicker();
    }
});


clearBtn.addEventListener('click', () => {
    vMax = 0; vMin = 99.0; vSum = 0;
    iMax = 0; iMin = 99.0; iSum = 0;
    sampleCount = 0;
    data = [[], [], []];
    markers = [];
    csvData = ["Time(s),Voltage(V),Current(A),Power(W),Marker"];
    startTimeMs = Date.now();
    ['v-max', 'v-min', 'v-avg', 'i-max', 'i-min', 'i-avg'].forEach(id =>
        document.getElementById(id).innerText = '0.000');
    csvBtn.textContent = 'Download CSV (0)';
    if (uplotChart) uplotChart.setData(data);
});

async function connect() {
    try {
        // Request port
        port = await navigator.serial.requestPort();
        await port.open({ baudRate: 115200 });
        clearCustomState();
        publishOverlay({ status: 'waiting', sample: null });

        // Update UI
        connectBtn.textContent = 'Disconnect';
        pauseBtn.disabled = false;
        clearBtn.disabled = false;
        statusDot.classList.add('connected');
        statusDot.classList.remove('dot-error');
        statusText.textContent = 'Connected';
        statusText.classList.remove('status-error');

        // Reset stats
        vMax = 0; vMin = 99.0; vSum = 0;
        iMax = 0; iMin = 99.0; iSum = 0;
        sampleCount = 0;
        data = [[], [], []];
        markers = [];
        if (uplotChart) uplotChart.setData(data);
        csvData = ["Time(s),Voltage(V),Current(A),Power(W),Marker"];
        startTimeMs = Date.now();
        csvBtn.disabled = false;
        csvBtn.textContent = 'Download CSV (0)';
        isAutoScrolling = true;
        isPaused = false;
        firstPacketReceived = false;
        pauseBtn.textContent = 'Pause';

        startDurationTicker();

        keepReading = true;
        readLoop();

        // Handshake: ping (01 01) → version (01 04) → stream enable (04 05 00)
        await sendPacket(0x01, 0x01, [0x00]);               // ping
        await new Promise(r => setTimeout(r, 150));         // wait for ACK
        await sendPacket(0x01, 0x04, [0x00]);               // version request
        await new Promise(r => setTimeout(r, 300));         // wait for version response
        await sendPacket(0x04, 0x05, [0x00]);               // enable stream

    } catch (e) {
        clearOverlay();
        if (e.name === 'NotFoundError') {
            // User cancelled — do nothing
        } else {
            // Ensure port is fully cleaned up so Connect works again
            if (port) { try { await port.close(); } catch (_) { } port = null; }
            statusDot.classList.remove('connected');
            statusDot.classList.add('dot-error');
            statusText.classList.add('status-error');
            if (e.name === 'NetworkError') {
                statusText.textContent = 'Port in use by another app';
                console.warn('Port busy:', e);
            } else {
                statusText.textContent = 'Connection error';
                console.error('Connection failed:', e);
            }
        }
    }

}


async function disconnect() {
    keepReading = false;
    isPaused = false;
    clearOverlay();
    stopDurationTicker();

    if (extendedStreamOn || extendedStreamWanted) await setExtendedStream(false);
    await sendPacket(0x04, 0x05, [0x01]);   // stream disable
    await new Promise(r => setTimeout(r, 80)); // wait for OS to flush the write buffer

    if (reader) {
        await reader.cancel();
    }


    connectBtn.textContent = 'Connect Device';
    pauseBtn.disabled = true;
    pauseBtn.textContent = 'Pause';
    clearBtn.disabled = true;
    statusDot.classList.remove('connected');
    statusDot.classList.remove('dot-error');
    statusText.textContent = 'Disconnected';
    statusText.classList.remove('status-error');
    clearCustomState();
    customProbeBtn.disabled = true;
}

function handleFrame(frame) {
    const { model, cmd, p1, p2, payload } = frame;
    if (model === 0x04 && cmd === 0x05 && payload.length === 8 && p2 === 0) {
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const currentA = view.getUint32(0, false) / 10000;
        const voltageV = view.getUint32(4, false) / 1000;
        if (!isPaused) {
            updateData(voltageV, currentA);
            if (obsEnabled) {
                const now = Date.now();
                if (!extendedStreamOn || now - overlayExtendedAt > 500) {
                    publishOverlaySample(voltageV, currentA, voltageV * currentA, now);
                }
            }
        }
        return;
    }
    if (model === 0x01 && cmd === 0x04 && payload.length >= 64 && p2 === 0) {
        const dec = new TextDecoder();
        const brand = dec.decode(payload.slice(0, 24)).replace(/\0/g, '').trim();
        const mdl = dec.decode(payload.slice(24, 48)).replace(/\0/g, '').trim();
        const hw = dec.decode(payload.slice(48, 56)).replace(/\0/g, '').trim();
        const fw = dec.decode(payload.slice(56, 64)).replace(/\0/g, '').trim();
        statusText.title = `${brand} ${mdl}  HW:${hw}  FW:${fw}`;
        console.log(`[Device] ${brand} ${mdl}  HW:${hw}  FW:${fw}`);
        return;
    }
    if (model !== 0x02) return;

    if (cmd === 0x01) {
        clearTimeout(probeTimer);
        if (p2 !== 0) {
            customProbeBtn.disabled = false;
            customProbeBtn.textContent = 'Detect Custom';
            statusText.textContent = 'Connected (stock mode)';
            publishOverlay({ hasDiode: false });
            return;
        }
        const info = CustomProtocol.decodeInfo(payload);
        if (!info) {
            customProbeBtn.disabled = false;
            customProbeBtn.textContent = 'Detect Custom';
            statusText.textContent = payload.length >= 4 &&
                String.fromCharCode(...payload.slice(0, 4)) === 'FBL1'
                ? 'Connected (bootloader)' : 'Connected (stock mode)';
            publishOverlay({ hasDiode: false });
            return;
        }
        customProbeBtn.disabled = true;
        customProbeBtn.textContent = 'Custom detected';
        customInfo = info;
        publishOverlay({ hasDiode: !!(info.capabilities & 2) });
        customPanel.hidden = false;
        customPanel.open = true;
        customInfoEl.textContent = `${info.identity || 'Unknown build'} (protocol ${info.protocol})`;
        statusText.textContent = 'Connected (custom firmware)';
        customFeedback(`Capabilities: ${info.capabilityNames.join(', ') || 'none'}`);
        customControlsEnabled(true);
        if (info.capabilities & 1) sendPacket(0x02, 0x02, [0]);
        if (info.capabilities & 4) sendPacket(0x02, 0x04, [0], 0);
        if (obsEnabled && (info.capabilities & 2)) sendPacket(0x02, 0x06, [0]);
        return;
    }
    if (!customInfo) return;

    if (p2 === 1) {
        const accepted = payload.length > 0 && payload[0] === 0x59;
        if (cmd === 0x03) {
            const requested = extendedStreamReplies.shift();
            if (requested !== undefined && accepted) extendedStreamOn = requested;
            if (!extendedStreamReplies.length) extendedStreamWanted = extendedStreamOn;
            setExtendedStreamButton();
        }
        if (cmd === 0x06) {
            if (accepted && (p1 === 1 || p1 === 2)) startDiodePolling();
            if (!accepted || p1 === 3 || p1 === 4) {
                clearInterval(diodeTimer);
                diodeTimer = null;
            }
            if (accepted && p1 >= 3) sendPacket(0x02, 0x06, [0], 0);
        }
        const action = cmd === 0x03 ? 'Extended stream' : cmd === 0x04 ? 'Settings' :
            cmd === 0x06 ? 'Diode command' : cmd === 0x07 ? 'Device command' : 'Command';
        customFeedback(`${action}: ${accepted ? 'accepted' : 'rejected'}`);
        return;
    }
    if (p2 !== 0) return;
    if ((cmd === 0x02 || cmd === 0x05) && (customInfo.capabilities & 1)) {
        const reading = CustomProtocol.decodeReading(payload);
        if (reading) {
            updateExtendedReading(reading);
            if (obsEnabled && cmd === 0x05 && extendedStreamOn) {
                overlayExtendedAt = reading.vbusValid ? Date.now() : 0;
                if (reading.vbusValid) {
                    publishOverlaySample(reading.vbusV, reading.ibusA, reading.powerW, overlayExtendedAt);
                }
            }
        }
    } else if (cmd === 0x04 && payload.length === 2) {
        document.getElementById('ext-fast').checked = !!payload[0];
        document.getElementById('ext-sound').checked = !!payload[1];
    } else if (cmd === 0x06 && p1 === 0) {
        const result = CustomProtocol.decodeDiode(payload);
        if (result) updateDiodeResults(result);
    }
}

async function readLoop() {
    let receiveBuffer = new Uint8Array(0);
    let connectionLost = false;

    while (port.readable && keepReading) {
        reader = port.readable.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) {
                    connectionLost = keepReading;
                    keepReading = false;
                    break;
                }

                // Append chunk
                let newBuffer = new Uint8Array(receiveBuffer.length + value.length);
                newBuffer.set(receiveBuffer);
                newBuffer.set(value, receiveBuffer.length);
                receiveBuffer = newBuffer;

                const parsed = CustomProtocol.consumeFrames(receiveBuffer);
                receiveBuffer = parsed.rest;
                for (const frame of parsed.frames) handleFrame(frame);
            }
        } catch (error) {
            if (keepReading) {
                console.error('Read error:', error);
                connectionLost = true;
                keepReading = false;
            }
        } finally {
            reader.releaseLock();
        }
    }

    if (connectionLost) clearOverlay();
    if (port) {
        await port.close();
        port = null;
    }
    if (connectionLost) {
        stopDurationTicker();
        connectBtn.textContent = 'Connect Device';
        pauseBtn.disabled = true;
        clearBtn.disabled = true;
        statusDot.classList.remove('connected');
        statusDot.classList.add('dot-error');
        statusText.textContent = 'Connection lost';
        clearCustomState();
        customProbeBtn.disabled = true;
    }
}

function updateData(v, i) {
    // Reset timeline on the very first sample so handshake delay is not counted
    if (!firstPacketReceived) {
        firstPacketReceived = true;
        startTimeMs = Date.now();
        stopDurationTicker();
        startDurationTicker();
    }

    sampleCount++;
    vSum += v;
    iSum += i;

    if (v > vMax) { vMax = v; document.getElementById('v-max').innerText = v.toFixed(3); }
    if (v < vMin) { vMin = v; document.getElementById('v-min').innerText = v.toFixed(3); }
    if (i > iMax) { iMax = i; document.getElementById('i-max').innerText = i.toFixed(3); }
    if (i < iMin) { iMin = i; document.getElementById('i-min').innerText = i.toFixed(3); }

    // Update averages every 10 samples to reduce DOM churn
    if (sampleCount % 10 === 0) {
        document.getElementById('v-avg').innerText = (vSum / sampleCount).toFixed(3);
        document.getElementById('i-avg').innerText = (iSum / sampleCount).toFixed(3);
    }

    // Update Digital Displays
    let p = v * i;
    document.getElementById('val-v').innerText = v.toFixed(3);
    document.getElementById('val-i').innerText = i.toFixed(3);
    document.getElementById('val-p').innerText = p.toFixed(3);

    // CSV Logging
    let elapsedSec = (Date.now() - startTimeMs) / 1000.0;
    csvData.push(`${elapsedSec.toFixed(3)},${v.toFixed(3)},${i.toFixed(3)},${p.toFixed(3)}`);
    if (csvData.length % 10 === 0) { // Update button text occasionally
        csvBtn.textContent = `Download CSV (${csvData.length - 1})`;
    }

    // Update uPlot Data
    data[0].push(elapsedSec);
    data[1].push(v);
    data[2].push(i);

    // Maintain memory history limit (max ~1 hour at 100Hz = 360,000 points)
    if (data[0].length > 300000) {
        data[0].shift(); data[1].shift(); data[2].shift();
    }

    if (uplotChart) {
        // Auto-scroll logic
        if (isAutoScrolling) {
            let maxVal = Math.max(currentWindow, elapsedSec);
            uplotChart.setScale('x', {
                min: Math.max(0, maxVal - currentWindow),
                max: maxVal
            });
        }

        // Pass data array (false = don't reset scales to auto since we handle X manually/with plugins)
        uplotChart.setData(data, false);
    }
}

// CSV Export Logic
csvBtn.addEventListener('click', () => {
    if (csvData.length <= 1) return;
    const blob = new Blob([csvData.join("\n")], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `qianli_log_${Date.now()}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
});

// ─── Nintendo Switch Auto-Annotate ───────────────────────────────────────────
//
// Ports the state machine from work/trace_annotator.py into JavaScript.
// Thresholds derived from switch_boot.md and usb_c_cold_start_analysis.md.

function runSwitchAnnotation() {
    if (data[0].length < 2) {
        alert('No trace data loaded. Load a CSV or connect a device first.');
        return;
    }

    const THRESHOLDS = {
        IDLE_CURRENT: 0.05,   // Below this → not yet active
        WAKE_VOLTAGE: 14.5,   // 15V PD profile
        EARLY_BOOT_I_MIN: 0.10,   // Current floor for early boot activity
        STAGE1_BATT_I_MIN: 0.35,   // Sustained current in Stage 1 battery logo mode (>350mA)
        STAGE1_BATT_SECS_MIN: 10.0,   // Must be active for ≥10s to be classified as battery charging
        PD_RESET_V_MAX: 5.0,    // Voltage collapses during PD controller reset
        PD_RESET_I_MAX: 0.05,   // Near-zero current during reset
        SLEEP_I_MAX: 0.03,   // Deep sleep maintenance current (<30mA)
        DROP_DELTA_I: 0.15,   // Significant drop from peak OS draw → screen off
    };

    const STATES = {
        UNKNOWN: 'UNKNOWN',
        OFF: 'OFF',
        EARLY_BOOT: 'EARLY_BOOT',
        PD_RESET: 'PD_RESET',
        STAGE1_BATTERY: 'STAGE1_BATTERY',
        MAIN_OS_BOOT: 'MAIN_OS_BOOT',
        SCREEN_OFF: 'SCREEN_OFF',
        BACKGROUND_ACTIVITY: 'BACKGROUND_ACTIVITY',
        CHARGING_SLEEP: 'CHARGING_SLEEP',
        SLEEP: 'SLEEP',
    };

    let state = STATES.UNKNOWN;
    const newMarkers = [];
    let peakOsCurrent = 0;
    let screenOffCurrent = 0;
    let hasBooted = false;
    let earlyBootTime = null;
    let lastMarkerState = null; // Only emit markers on state changes

    for (let idx = 0; idx < data[0].length; idx++) {
        const t = data[0][idx];
        const v = data[1][idx];
        const i = data[2][idx];

        let nextState = state;
        let label = null;

        // ─ Global Override: Voltage collapse to <5V (PD Reset) can happen from any active state ─
        if (state !== STATES.PD_RESET && state !== STATES.UNKNOWN && state !== STATES.OFF) {
            if (v < THRESHOLDS.PD_RESET_V_MAX && i <= THRESHOLDS.EARLY_BOOT_I_MIN) {
                nextState = STATES.PD_RESET;
                label = 'PD Reset (Normal)';
            }
        }

        if (nextState === state) {
            switch (state) {
                case STATES.UNKNOWN:
                case STATES.OFF:
                    if (v > THRESHOLDS.WAKE_VOLTAGE && i > THRESHOLDS.IDLE_CURRENT) {
                        nextState = STATES.EARLY_BOOT;
                        earlyBootTime = t;
                        label = 'Early Boot / PD Active';
                    } else {
                        nextState = STATES.OFF;
                    }
                    break;

                case STATES.EARLY_BOOT:
                    // Normal path: PD Reset (now handled by global override)
                    // Stage 1 battery path: sustained high current with no PD reset for >10s
                    if (i >= THRESHOLDS.STAGE1_BATT_I_MIN && earlyBootTime !== null && (t - earlyBootTime) >= THRESHOLDS.STAGE1_BATT_SECS_MIN) {
                        nextState = STATES.STAGE1_BATTERY;
                        label = 'Stage 1 / Battery Charging';
                    }
                    break;

                case STATES.STAGE1_BATTERY:
                    // Stay here until voltage collapses (PD Reset global override), nothing to do per-tick
                    break;

                case STATES.PD_RESET:
                    if (v > THRESHOLDS.WAKE_VOLTAGE && i > THRESHOLDS.EARLY_BOOT_I_MIN) {
                        nextState = STATES.MAIN_OS_BOOT;
                        label = hasBooted ? 'Horizon OS Boot (Secondary)' : 'Horizon OS Boot';
                        hasBooted = true;
                    }
                    break;

                case STATES.MAIN_OS_BOOT:
                    if (i > peakOsCurrent) peakOsCurrent = i;
                    if (v > THRESHOLDS.WAKE_VOLTAGE) {
                        if (i < THRESHOLDS.SLEEP_I_MAX) {
                            nextState = STATES.SLEEP;
                            label = 'Deep Sleep';
                        } else if (peakOsCurrent > 0.8 && i < peakOsCurrent - THRESHOLDS.DROP_DELTA_I) {
                            nextState = STATES.SCREEN_OFF;
                            screenOffCurrent = i;
                            label = 'Screen Off / Idle Charge';
                        }
                    }
                    break;

                case STATES.SCREEN_OFF:
                    if (v > THRESHOLDS.WAKE_VOLTAGE) {
                        if (i < THRESHOLDS.SLEEP_I_MAX) {
                            nextState = STATES.SLEEP;
                            label = 'Deep Sleep';
                        } else if (i > screenOffCurrent + 0.1) {
                            nextState = STATES.BACKGROUND_ACTIVITY;
                            label = 'Background Activity';
                        }
                    }
                    break;

                case STATES.BACKGROUND_ACTIVITY:
                    if (v > THRESHOLDS.WAKE_VOLTAGE) {
                        if (i < THRESHOLDS.SLEEP_I_MAX) {
                            nextState = STATES.SLEEP;
                            label = 'Deep Sleep';
                        } else if (i < screenOffCurrent + 0.05) {
                            nextState = STATES.CHARGING_SLEEP;
                            label = 'Charging Sleep';
                        }
                    }
                    break;

                case STATES.CHARGING_SLEEP:
                    if (v > THRESHOLDS.WAKE_VOLTAGE && i < THRESHOLDS.SLEEP_I_MAX) {
                        nextState = STATES.SLEEP;
                        label = 'Deep Sleep';
                    }
                    break;

                case STATES.SLEEP:
                    break;
            }
        }

        if (nextState !== state && label && nextState !== lastMarkerState) {
            newMarkers.push({ time: t, label, auto: true });
            lastMarkerState = nextState;
        }

        state = nextState;
    }

    if (newMarkers.length === 0) {
        console.warn('Auto-Annotate: no Switch boot stages detected in this trace.');
        return;
    }

    // Merge with existing markers (avoid duplicating same time)
    for (const nm of newMarkers) {
        const duplicate = markers.some(m => Math.abs(m.time - nm.time) < 0.05);
        if (!duplicate) {
            markers.push(nm);

            // Also write into the CSV row nearest to this timestamp
            let dataIdx = -1;
            let minDiff = Infinity;
            for (let i = 0; i < data[0].length; i++) {
                const diff = Math.abs(data[0][i] - nm.time);
                if (diff < minDiff) { minDiff = diff; dataIdx = i; }
            }
            if (dataIdx >= 0 && dataIdx + 1 < csvData.length) {
                const targetRow = csvData[dataIdx + 1];
                const parts = targetRow.split(',');
                if (parts.length === 4) {
                    csvData[dataIdx + 1] = targetRow + `,${nm.label}`;
                } else if (parts.length > 4) {
                    csvData[dataIdx + 1] = targetRow + `|${nm.label}`;
                }
            }
        }
    }

    if (uplotChart) uplotChart.redraw();

    console.log(`Auto-Annotate: placed ${newMarkers.length} marker(s).`, newMarkers.map(m => `${m.time.toFixed(2)}s — ${m.label}`));
}

document.getElementById('annotate-btn').addEventListener('click', runSwitchAnnotation);

} // Browser-only monitor UI.


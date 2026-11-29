const query = new URLSearchParams(window.location.search);
const obs = query.get('obs') === '1';
const byId = id => document.getElementById(id);
const offline = { status: 'offline', sample: null, diode: null, hasDiode: null };
const samples = [];
const historySize = 150;
const meters = { voltage: 'voltageV', current: 'currentA', power: 'powerW' };
const graph = byId('graph');
const ctx = graph.getContext('2d');
let limits = {};
let snapshot = offline;
let pinState = '';

function setView(view) {
    const selected = ['power', 'pins', 'both'].includes(view) ? view : 'power';
    byId('view').value = selected;
    document.querySelector('.overlay').dataset.view = selected;
    byId('power-panel').hidden = selected === 'pins';
    byId('pin-panel').hidden = selected === 'power';
    byId('serial-probe').hidden = selected === 'power';
    drawGraph();
}

function drawGraph() {
    const width = graph.clientWidth;
    const height = graph.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    graph.width = Math.round(width * ratio);
    graph.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    ctx.strokeStyle = '#24242c';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i <= 3; i++) {
        const y = i * height / 4 + .5;
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
    }
    ctx.stroke();

    if (samples.length < 2) return;
    const style = getComputedStyle(graph);
    for (const [key, color, minTop] of [
        ['voltageV', '--voltage', 5], ['currentA', '--current', 1],
    ]) {
        const top = Math.max(minTop, ...samples.map(sample => sample[key])) * 1.1;
        ctx.strokeStyle = style.getPropertyValue(color).trim();
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.beginPath();
        samples.forEach((sample, i) => {
            const x = width - 2 - (samples.length - 1 - i) * (width - 4) / Math.max(12, samples.length - 1);
            const y = height - 5 - sample[key] / top * (height - 10);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
    }
}

function renderPower() {
    const { status, sample, diode } = snapshot;
    const fresh = status === 'live' && sample && Date.now() - sample.timestamp < 4000;
    const label = byId('power-status');
    label.dataset.live = String(Boolean(fresh));
    label.textContent = fresh ? 'Live' :
        diode?.state === 'Running' && status !== 'offline' ? 'Testing pins' :
        status === 'offline' ? 'Monitor offline' :
        status === 'disconnected' ? 'Disconnected' : 'Waiting for data';
    for (const [id, key] of Object.entries(meters)) {
        byId(id).textContent = fresh ? sample[key].toFixed(3) : '–';
    }
    for (const id of ['voltage', 'current']) {
        byId(id + '-max').textContent = fresh ? limits[id].max.toFixed(3) : '–';
        byId(id + '-min').textContent = fresh ? limits[id].min.toFixed(3) : '–';
    }
}

function pinValue(pin) {
    const value = document.createElement('span');
    value.className = pin.good ? 'pin-value' : 'pin-value bad';
    value.textContent = pin.overLimit ? 'OL' : pin.voltageV.toFixed(3);
    value.title = pin.verdict;
    value.setAttribute('aria-label', value.textContent + ', ' + pin.verdict);
    return value;
}

function pinTable(title, pins) {
    const table = document.createElement('table');
    table.className = 'pin-table';
    table.createCaption().textContent = title;
    const body = table.createTBody();
    for (const pin of pins) {
        const row = body.insertRow();
        const contact = document.createElement('th');
        contact.scope = 'row';
        contact.textContent = pin.pin;
        row.append(contact);
        row.insertCell().textContent = pin.signal;
        row.insertCell().append(pinValue(pin));
    }
    return table;
}

function renderPins() {
    const { status, hasDiode, diode } = snapshot;
    const message = byId('pin-message');
    const readings = byId('pin-readings');
    const complete = diode?.state === 'Done' && diode.pins.length > 0;
    byId('pin-kind').textContent = complete || diode?.state === 'Running' ? diode.kind : 'Diode test';
    byId('pin-unit').hidden = !complete;
    message.hidden = complete;
    readings.hidden = !complete;
    readings.replaceChildren();
    if (!complete) {
        message.textContent = status === 'offline' ? 'Open the web monitor to share readings.' :
            status === 'disconnected' ? 'Connect the tester to show readings.' :
            hasDiode === false ? 'Pin readings need compatible custom firmware.' :
            hasDiode === null ? 'Select Detect Custom to enable pin readings.' :
            diode?.state === 'Running' ? 'Test in progress…' :
            diode?.state === 'Aborted' ? 'Test aborted.' : 'Waiting for a diode test.';
        return;
    }

    const grid = document.createElement('div');
    grid.className = 'pin-grid';
    readings.append(grid);
    if (diode.kind === 'Type-C') {
        const pins = diode.pins.flatMap(pin => pin.pin.split('/').map(contact => ({ ...pin, pin: contact })));
        pins.sort((a, b) => a.pin.localeCompare(b.pin));
        for (const side of ['A', 'B']) {
            grid.append(pinTable(side + ' side', pins.filter(pin => pin.pin.startsWith(side))));
        }
    } else {
        grid.classList.add('single');
        grid.append(pinTable('Contacts', [...diode.pins].sort((a, b) => Number(a.pin) - Number(b.pin))));
    }
}

function update(next) {
    if (next.sample && next.sample.timestamp !== snapshot.sample?.timestamp) {
        samples.push(next.sample);
        if (samples.length > historySize) samples.shift();
        for (const id of ['voltage', 'current']) {
            const value = next.sample[meters[id]];
            const { min, max } = limits[id] || { min: value, max: value };
            limits[id] = { min: Math.min(min, value), max: Math.max(max, value) };
        }
        drawGraph();
    } else if (!next.sample && snapshot.sample) {
        samples.length = 0;
        limits = {};
        drawGraph();
    }
    snapshot = next;
    renderPower();
    const connected = next.status === 'live' || next.status === 'waiting';
    const key = JSON.stringify([connected ? 'connected' : next.status, next.hasDiode, next.diode]);
    if (key !== pinState) {
        pinState = key;
        renderPins();
    }
}

async function pollRelay() {
    try {
        const response = await fetch('/api/overlay', {
            cache: 'no-store',
            signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error('Relay unavailable');
        update(await response.json());
    } catch {
        update(offline);
    }
    setTimeout(pollRelay, 250);
}

function connectSerial() {
    const serial = navigator.serial;
    const button = byId('serial-connect');
    const probe = byId('serial-probe');
    const message = byId('connection-message');
    let port = null, reader = null, reading = null, probeTimer = null;
    let stopping = false;

    function feedback(text) {
        message.textContent = text;
        message.hidden = !text;
    }

    async function send(model, cmd, payload = [0]) {
        const writer = port.writable.getWriter();
        try {
            await writer.write(CustomProtocol.buildPacket(model, cmd, payload));
        } finally {
            writer.releaseLock();
        }
    }

    function onFrame({ model, cmd, p2, payload }) {
        if (model === 4 && cmd === 5 && p2 === 0 && payload.length === 8) {
            const view = new DataView(payload.buffer, payload.byteOffset, 8);
            const voltageV = view.getUint32(4) / 1000;
            const currentA = view.getUint32(0) / 10000;
            update({ ...snapshot, status: 'live', sample: {
                voltageV, currentA, powerW: voltageV * currentA, timestamp: Date.now(),
            } });
        }
        if (model === 2 && cmd === 1) {
            clearTimeout(probeTimer);
            const supported = p2 === 0 && Boolean(CustomProtocol.decodeInfo(payload)?.capabilities & 2);
            update({ ...snapshot, hasDiode: supported });
            probe.disabled = supported;
            if (supported) send(2, 6).catch(() => feedback('Could not request pin readings.'));
        }
        if (model === 2 && cmd === 6 && p2 === 0 && snapshot.hasDiode) {
            const diode = CustomProtocol.decodeDiode(payload);
            if (diode) update({ ...snapshot, diode });
        }
    }

    async function read(device) {
        let buffer = new Uint8Array(0);
        reader = device.readable.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                const chunk = new Uint8Array(buffer.length + value.length);
                chunk.set(buffer);
                chunk.set(value, buffer.length);
                const parsed = CustomProtocol.consumeFrames(chunk);
                buffer = parsed.rest;
                parsed.frames.forEach(onFrame);
            }
        } catch {
            if (!stopping) feedback('Tester connection lost.');
        } finally {
            reader.releaseLock();
            reader = null;
            await device.close().catch(() => {});
            port = null;
            clearTimeout(probeTimer);
            button.textContent = 'Connect tester';
            button.disabled = false;
            probe.disabled = true;
            update({ ...offline, status: 'disconnected' });
        }
    }

    button.disabled = !serial;
    probe.disabled = true;
    if (!serial) feedback('Use a Web Serial browser or the local OBS relay.');
    button.addEventListener('click', async () => {
        button.disabled = true;
        feedback('');
        if (port) {
            stopping = true;
            try {
                await send(4, 5, [1]);
            } catch {
                // The tester may already be unplugged.
            }
            if (reader) await reader.cancel().catch(() => {});
            await reading;
            return;
        }
        try {
            const device = await serial.requestPort();
            await device.open({ baudRate: 115200 });
            port = device;
            stopping = false;
            update({ ...offline, status: 'waiting' });
            reading = read(device);
            await send(1, 1);
            await new Promise(resolve => setTimeout(resolve, 150));
            await send(1, 4);
            await new Promise(resolve => setTimeout(resolve, 300));
            await send(4, 5);
            if (port === device) {
                button.textContent = 'Disconnect';
                probe.disabled = false;
            }
        } catch (error) {
            if (reader) await reader.cancel().catch(() => {});
            if (reading) await reading;
            if (error.name !== 'NotFoundError') feedback('Could not open the tester. Check the USB connection and close other serial apps.');
        } finally {
            button.disabled = false;
        }
    });

    probe.addEventListener('click', async () => {
        probe.disabled = true;
        feedback('');
        try {
            probeTimer = setTimeout(() => {
                update({ ...snapshot, hasDiode: false });
                probe.disabled = false;
            }, 1500);
            await send(2, 1);
        } catch {
            clearTimeout(probeTimer);
            probe.disabled = false;
            feedback('Could not detect custom firmware.');
        }
    });
}

byId('history').hidden = query.get('graph') === '0';
setView(query.get('view'));
window.addEventListener('resize', drawGraph);
if (obs) {
    update(offline);
    pollRelay();
} else {
    byId('controls').hidden = false;
    byId('view').addEventListener('change', event => setView(event.target.value));
    update({ ...offline, status: 'disconnected' });
    connectSerial();
    setInterval(renderPower, 1000);
}

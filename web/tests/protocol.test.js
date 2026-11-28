const test = require('node:test');
const assert = require('node:assert/strict');
const proto = require('../app.js');

test('legacy and extended requests keep the eight-byte wire header', () => {
    assert.deepEqual([...proto.buildPacket(1, 1, [0])],
        [0xDA, 1, 0, 1, 1, 0, 0, 0, 0]);
    assert.deepEqual([...proto.buildPacket(2, 3, [1, 0, 200])],
        [0xDA, 3, 0, 2, 3, 0, 0, 201, 1, 0, 200]);
    assert.deepEqual([...proto.buildPacket(2, 4, [1, 0], 1)],
        [0xDA, 2, 0, 2, 4, 1, 0, 1, 1, 0]);
});

test('frame parser handles chunks, noise, and a bad checksum', () => {
    const stock = proto.buildPacket(4, 5, [0, 0, 0x27, 0x10, 0, 0, 0x13, 0x88]);
    const custom = proto.buildPacket(2, 3, [0x59], 0, 1);
    const bad = Uint8Array.from(custom);
    bad[7] ^= 1;
    const first = proto.consumeFrames(Uint8Array.from([7, 8, ...stock.slice(0, 6)]));
    assert.equal(first.frames.length, 0);
    const second = proto.consumeFrames(Uint8Array.from([...first.rest, ...stock.slice(6), ...bad, ...custom]));
    assert.deepEqual(second.frames.map(f => [f.model, f.cmd, f.p2]), [[4, 5, 0], [2, 3, 1]]);
    assert.equal(second.rest.length, 0);
});

test('custom identity, readings, and diode results decode in wire units', () => {
    const info = new Uint8Array(40);
    info.set(Buffer.from('CFW1'), 0);
    info[4] = 1;
    info[5] = 0x0F;
    info.set(Buffer.from('custom-fw tag v1.2'), 8);
    assert.deepEqual(proto.decodeInfo(info), {
        protocol: 1, capabilities: 15,
        capabilityNames: ['lines', 'diode', 'settings', 'ui'],
        identity: 'custom-fw tag v1.2',
    });
    assert.equal(proto.decodeInfo(Buffer.from('FBL1')), null);

    const reading = new Uint8Array(26);
    const view = new DataView(reading.buffer);
    view.setUint32(0, 9030);
    view.setUint32(4, 19990);
    view.setUint32(8, 18051);
    [1234, 100, 200, 3456].forEach((v, i) => view.setUint16(12 + i * 2, v));
    reading[20] = 1 | 2 | 4 | 8 | 16 | 32;
    reading[21] = 2;
    view.setUint32(22, 98765);
    assert.deepEqual(proto.decodeReading(reading), {
        vbusV: 9.03, ibusA: 1.999, powerW: 18.051,
        cc1V: 1.234, dmV: 0.1, dpV: 0.2, cc2V: 3.456,
        vbusValid: true, linesValid: true, fastSampling: true,
        sound: true, diodeMode: true, testRunning: true,
        detected: 'Lightning', uptimeMs: 98765,
    });
    assert.equal(proto.decodeReading(reading.slice(1)), null);

    const result = Uint8Array.from([2, 1, 1, 1, 2, 0x04, 0xD2, 0, 0x00, 0x0A, 2]);
    assert.deepEqual(proto.decodeDiode(result), {
        state: 'Done', kind: 'Type-C', detected: 'Type-C', portMode: 'Diode',
        pins: [
            { pin: 'A11', signal: 'RX2+', voltageV: 1.234, verdict: 'OK', good: true, overLimit: false },
            { pin: 'A10', signal: 'RX2-', voltageV: 0.01, verdict: 'Short', good: false, overLimit: false },
        ],
    });
    const open = Uint8Array.from([2, 2, 2, 1, 1, 0xFF, 0xFF, 1]);
    assert.deepEqual(proto.decodeDiode(open).pins[0], {
        pin: '7', signal: 'L1N', voltageV: 65.535,
        verdict: 'Open', good: true, overLimit: true,
    });
    assert.equal(proto.decodeDiode(result.slice(0, -1)), null);
});

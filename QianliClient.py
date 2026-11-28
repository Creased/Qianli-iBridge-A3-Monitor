#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Serial client for stock and custom iBridge A3 firmware."""

import argparse
import queue
import struct
import threading
import time

import serial


CAPABILITIES = {
    0x01: "lines",
    0x02: "diode",
    0x04: "settings",
    0x08: "ui",
    0x10: "system",
    0x20: "update",
    0x40: "boot_entry",
    0x80: "sram_load",
}

READING_FLAGS = {
    0x01: "voltage_valid",
    0x02: "lines_valid",
    0x04: "fast_sampling",
    0x08: "sound_on",
    0x10: "diode_mode",
    0x20: "test_running",
}

DIODE_STATES = ("idle", "running", "done", "aborted")
DIODE_KINDS = ("none", "typec", "lightning")
DIODE_VERDICTS = ("value_ok", "open_ok", "short", "open_bad", "low_bad")
DIODE_PINS = {
    1: (
        "RX2+", "RX2-", "SBU1", "D-(A)", "D+(A)", "TX2+", "TX2-",
        "TX1-", "TX1+", "RX1+", "RX1-", "D+(B)", "D-(B)", "SBU2",
        "CC1", "CC2", "VBUS",
    ),
    2: ("L1n", "L1p", "PWR", "ID0", "L0n", "L0p", "ID1"),
}


def _named(values, index):
    return values[index] if index < len(values) else f"unknown({index})"


class QianliClient:
    MAGIC_BYTE = 0xDA
    MAX_RESPONSE_PAYLOAD = 128

    def __init__(self, port, baud_rate=115200):
        self.port = port
        self.baud_rate = baud_rate
        self.ser = None
        self.running = False
        self.rx_thread = None
        self.data_queue = queue.Queue(maxsize=100)
        self._buffer = bytearray()

        self.voltage_v = 0.0
        self.current_a = 0.0
        self.last_update = 0
        self.device_version = None
        self.custom_info = None
        self.custom_settings = None
        self.diode_results = None
        self.last_custom_status = None
        self._latest_extended_reading = None

    def connect(self):
        """Establish a serial connection and start receiving frames."""
        try:
            self.ser = serial.Serial(self.port, self.baud_rate, timeout=1)
            self.ser.reset_input_buffer()
            self.ser.reset_output_buffer()
            self._buffer.clear()
            self.device_version = None
            self.custom_info = None
            self.custom_settings = None
            self.diode_results = None
            self.last_custom_status = None
            self._latest_extended_reading = None
            self.running = True
            self.rx_thread = threading.Thread(target=self._rx_loop, daemon=True)
            self.rx_thread.start()
            print(f"[Qianli] Connected to {self.port}")
            return True
        except Exception as exc:
            print(f"[Qianli] Connection failed: {exc}")
            return False

    def disconnect(self):
        """Close the serial connection cleanly."""
        self.running = False
        if self.rx_thread and self.rx_thread is not threading.current_thread():
            self.rx_thread.join(timeout=1)
        if self.ser and self.ser.is_open:
            self.ser.close()
        print("[Qianli] Disconnected")

    def _send(self, model, cmd, p1=0, payload=b""):
        self.ser.write(self._build_packet(model, cmd, bytes((p1, 0)), payload))

    def ping(self):
        """Send the compatible model-1 ping."""
        self._send(0x01, 0x01)
        time.sleep(0.15)

    def enable_stream(self):
        """Enable the compatible eight-byte current/voltage stream."""
        self._send(0x04, 0x05, payload=b"\x00")

    def disable_stream(self):
        """Disable the compatible stream."""
        self._send(0x04, 0x05, payload=b"\x01")

    def request_version(self):
        """Request the compatible model-1 version record."""
        self._send(0x01, 0x04)

    def probe_custom(self):
        """Request the optional custom firmware identity."""
        self._send(0x02, 0x01)

    def request_custom_reading(self):
        """Request one extended measurement record."""
        self._send(0x02, 0x02)

    def enable_custom_stream(self, period_ms=200):
        """Enable extended measurements at a period from 10 to 60000 ms."""
        if not isinstance(period_ms, int) or not 10 <= period_ms <= 60000:
            raise ValueError("period_ms must be an integer from 10 to 60000")
        self._send(0x02, 0x03, payload=b"\x01" + struct.pack(">H", period_ms))

    def disable_custom_stream(self):
        """Disable the extended measurement stream."""
        self._send(0x02, 0x03, payload=b"\x00")

    def request_custom_settings(self):
        """Read the current fast-sampling and sound settings."""
        self._send(0x02, 0x04)

    def set_custom_settings(self, sampling=None, sound=None):
        """Set RAM-only settings. None leaves a setting unchanged."""
        def setting_byte(value):
            if value is None:
                return 0xFF
            if value not in (0, 1, False, True):
                raise ValueError("settings must be True, False, 0, 1, or None")
            return int(value)

        self._send(
            0x02, 0x04, p1=1,
            payload=bytes((setting_byte(sampling), setting_byte(sound))),
        )

    def request_diode_results(self):
        """Request the latest Type-C or Lightning diode test result."""
        self._send(0x02, 0x06, p1=0)

    def start_diode_test(self, kind):
        """Start a Type-C or Lightning diode test."""
        if isinstance(kind, str):
            kind = {"typec": 1, "lightning": 2}.get(kind.lower())
        if kind not in (1, 2):
            raise ValueError("kind must be 'typec', 'lightning', 1, or 2")
        self._send(0x02, 0x06, p1=kind)

    def abort_diode_test(self):
        self._send(0x02, 0x06, p1=3)

    def set_diode_mode(self, enabled):
        """Enable diode mode and detection, or return to power mode."""
        self._send(0x02, 0x06, p1=5 if enabled else 4)

    def set_plug_detection(self, enabled):
        """Enable detection in diode mode, or stop background detection."""
        self._send(0x02, 0x06, p1=5 if enabled else 6)

    def go_to_page(self, page):
        """Select a page on the custom firmware display."""
        if not isinstance(page, int) or not 0 <= page < 34:
            raise ValueError("page must be an integer from 0 to 33")
        self._send(0x02, 0x07, p1=1, payload=bytes((page,)))

    def beep(self):
        self._send(0x02, 0x07, p1=2)

    def get_latest_reading(self):
        """Return the original (voltage V, current A, timestamp) tuple."""
        return self.voltage_v, self.current_a, self.last_update

    def get_latest_extended_reading(self):
        """Return the latest custom reading, or None until one arrives."""
        return (
            dict(self._latest_extended_reading)
            if self._latest_extended_reading is not None else None
        )

    @staticmethod
    def _calc_checksum(data):
        checksum = 0
        for byte in data:
            checksum ^= byte
        return checksum

    def _build_packet(self, model, cmd, params=b"\x00\x00", payload=b""):
        """Construct a frame; retain the one-byte dummy for empty requests."""
        payload = bytes(payload) or b"\x00"
        if len(params) != 2 or len(payload) > 1280:
            raise ValueError("invalid frame parameters or payload length")
        return (
            bytes((self.MAGIC_BYTE,))
            + struct.pack("<H", len(payload))
            + bytes((model, cmd))
            + bytes(params)
            + bytes((self._calc_checksum(payload),))
            + payload
        )

    def _rx_loop(self):
        while self.running and self.ser and self.ser.is_open:
            try:
                waiting = self.ser.in_waiting
                if waiting:
                    self._buffer.extend(self.ser.read(waiting))
                    self._parse_buffer()
                else:
                    time.sleep(0.01)
            except Exception as exc:
                print(f"[RX Error] {exc}")
                break

    def _parse_buffer(self):
        """Consume complete valid frames, recovering after bad framing."""
        while len(self._buffer) >= 8:
            if self._buffer[0] != self.MAGIC_BYTE:
                del self._buffer[0]
                continue
            length = struct.unpack_from("<H", self._buffer, 1)[0]
            if length > self.MAX_RESPONSE_PAYLOAD:
                del self._buffer[0]
                continue
            total_length = 8 + length
            if len(self._buffer) < total_length:
                return
            packet = self._buffer[:total_length]
            payload = bytes(packet[8:])
            if packet[7] != self._calc_checksum(payload):
                del self._buffer[0]
                continue
            del self._buffer[:total_length]
            try:
                self._handle_packet(
                    packet[3], packet[4], payload, p1=packet[5], p2=packet[6]
                )
            except (ValueError, struct.error, UnicodeError) as exc:
                print(f"[Decode Error] {exc}")

    def _handle_packet(self, model, cmd, payload, p1=0, p2=0):
        if model == 0x04 and cmd == 0x05 and p2 == 0 and len(payload) == 8:
            current_raw, voltage_mv = struct.unpack(">II", payload)
            self.current_a = current_raw / 10000.0
            self.voltage_v = voltage_mv / 1000.0
            self.last_update = time.time()
            return

        if model == 0x01 and cmd == 0x04 and p2 == 0 and len(payload) >= 64:
            fields = {
                "Brand": payload[0:24],
                "Model": payload[24:48],
                "HW": payload[48:56],
                "FW": payload[56:64],
            }
            if len(payload) >= 92:
                fields["UID"] = payload[68:92]
            self.device_version = {
                key: value.decode("ascii", errors="ignore").strip("\x00")
                for key, value in fields.items()
            }
            return

        if model != 0x02:
            return
        if p2 == 1 and payload in (b"Y", b"N"):
            self.last_custom_status = {
                "command": cmd,
                "p1": p1,
                "ok": payload == b"Y",
                "timestamp": time.time(),
            }
            return
        if p2 != 0:
            return

        if cmd == 1 and len(payload) == 40 and payload[:4] == b"CFW1":
            caps = payload[5]
            self.custom_info = {
                "identity": payload[8:40].split(b"\x00", 1)[0].decode(
                    "ascii", errors="replace"
                ),
                "protocol_version": payload[4],
                "capability_bits": caps,
                "capabilities": {
                    name: bool(caps & bit) for bit, name in CAPABILITIES.items()
                },
            }
        elif cmd in (2, 5) and len(payload) == 26:
            (voltage_mv, current_raw, power_mw, cc1_mv, dm_mv, dp_mv,
             cc2_mv, flags, detected, uptime_ms) = struct.unpack(
                 ">IIIHHHHBBI", payload
             )
            reading = {
                "voltage_v": voltage_mv / 1000.0,
                "current_a": current_raw / 10000.0,
                "power_w": power_mw / 1000.0,
                "cc1_v": cc1_mv / 1000.0,
                "dm_v": dm_mv / 1000.0,
                "dp_v": dp_mv / 1000.0,
                "cc2_v": cc2_mv / 1000.0,
                "flags": flags,
                "detected": _named(DIODE_KINDS, detected),
                "uptime_ms": uptime_ms,
            }
            reading.update({
                name: bool(flags & bit) for bit, name in READING_FLAGS.items()
            })
            self._latest_extended_reading = reading
            self.voltage_v = reading["voltage_v"]
            self.current_a = reading["current_a"]
            self.last_update = time.time()
        elif cmd == 4 and len(payload) == 2:
            self.custom_settings = {
                "sampling_fast": bool(payload[0]),
                "sound_on": bool(payload[1]),
            }
        elif cmd == 6 and len(payload) >= 5:
            state, kind, detected, mode, count = payload[:5]
            if count > 17 or len(payload) != 5 + 3 * count:
                return
            pins = DIODE_PINS.get(kind, ())
            samples = []
            for index in range(count):
                mv, verdict = struct.unpack_from(">HB", payload, 5 + 3 * index)
                samples.append({
                    "index": index,
                    "pin": pins[index] if index < len(pins) else str(index),
                    "voltage_v": mv / 1000.0,
                    "millivolts": mv,
                    "verdict": _named(DIODE_VERDICTS, verdict),
                })
            self.diode_results = {
                "state": _named(DIODE_STATES, state),
                "kind": _named(DIODE_KINDS, kind),
                "detected": _named(DIODE_KINDS, detected),
                "port_mode": "diode" if mode == 1 else "power",
                "samples": samples,
            }


def _wait_for(getter, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = getter()
        if value is not None:
            return value
        time.sleep(0.05)
    return None


def main():
    parser = argparse.ArgumentParser(description="Qianli iBridge A3 serial client")
    parser.add_argument(
        "port", nargs="?", default="COM5",
        help="serial port, such as COM5 or /dev/ttyUSB0",
    )
    parser.add_argument(
        "command", nargs="?", default="monitor",
        choices=("monitor", "version", "custom-info", "custom-read",
                 "custom-settings", "diode-results"),
    )
    args = parser.parse_args()

    client = QianliClient(args.port)
    if not client.connect():
        return 1
    try:
        if args.command == "monitor":
            client.enable_stream()
            print("Monitoring... Press Ctrl+C to stop")
            try:
                while True:
                    voltage, current, _ = client.get_latest_reading()
                    print(
                        f"\rVoltage: {voltage:.3f} V  |  Current: {current:.3f} A   ",
                        end="",
                    )
                    time.sleep(0.1)
            except KeyboardInterrupt:
                print("\nStopping...")
            finally:
                client.disable_stream()
            return 0

        requests = {
            "version": (client.request_version, lambda: client.device_version),
            "custom-info": (client.probe_custom, lambda: client.custom_info),
            "custom-read": (
                client.request_custom_reading, client.get_latest_extended_reading
            ),
            "custom-settings": (
                client.request_custom_settings, lambda: client.custom_settings
            ),
            "diode-results": (
                client.request_diode_results, lambda: client.diode_results
            ),
        }
        request, getter = requests[args.command]
        request()
        result = _wait_for(getter)
        if result is None:
            print("No response received.")
            return 1
        for key, value in result.items():
            print(f"{key}: {value}")
        return 0
    finally:
        client.disconnect()


if __name__ == "__main__":
    raise SystemExit(main())

"""Hardware-free protocol fixtures for the Python serial client."""

import struct
import sys
import types
import unittest

try:
    import serial  # noqa: F401
except ImportError:
    sys.modules["serial"] = types.SimpleNamespace(Serial=None)

from QianliClient import QianliClient


class FakeSerial:
    def __init__(self):
        self.writes = []
        self.is_open = True

    def write(self, data):
        self.writes.append(bytes(data))


def frame(model, cmd, payload, p1=0, p2=0):
    payload = bytes(payload)
    checksum = 0
    for byte in payload:
        checksum ^= byte
    return (
        b"\xda" + struct.pack("<H", len(payload))
        + bytes((model, cmd, p1, p2, checksum)) + payload
    )


def deliver(client, data, chunk_size=None):
    if chunk_size is None:
        chunk_size = len(data)
    for start in range(0, len(data), chunk_size):
        client._buffer.extend(data[start:start + chunk_size])
        client._parse_buffer()


class ClientProtocolTests(unittest.TestCase):
    def setUp(self):
        self.client = QianliClient("fixture")
        self.client.ser = FakeSerial()

    def test_stock_stream_and_version_survive_fragmentation(self):
        self.client.enable_stream()
        self.assertEqual(
            self.client.ser.writes[-1], frame(4, 5, b"\x00")
        )
        deliver(self.client, frame(4, 5, struct.pack(">II", 12345, 9030)), 3)
        voltage, current, updated = self.client.get_latest_reading()
        self.assertEqual(voltage, 9.03)
        self.assertEqual(current, 1.2345)
        self.assertGreater(updated, 0)

        version = (
            b"Qianli".ljust(24, b"\x00")
            + b"Tail".ljust(24, b"\x00")
            + b"Q10.0".ljust(8, b"\x00")
            + b"0101043".ljust(8, b"\x00")
            + b"24".ljust(4, b"\x00")
            + b"0123456789ABCDEF01234567"
        )
        deliver(self.client, frame(1, 4, version), 7)
        self.assertEqual(self.client.device_version["FW"], "0101043")
        self.assertEqual(
            self.client.device_version["UID"], "0123456789ABCDEF01234567"
        )

    def test_custom_probe_and_capabilities(self):
        self.client.probe_custom()
        self.assertEqual(
            self.client.ser.writes[-1], frame(2, 1, b"\x00")
        )
        identity = b"iBridge A3 Tester v0.1.0"
        info = b"CFW1" + bytes((1, 0x5F, 0, 0)) + identity.ljust(32, b"\x00")
        deliver(self.client, frame(2, 1, info), 5)
        self.assertEqual(self.client.custom_info["identity"], identity.decode())
        self.assertEqual(self.client.custom_info["protocol_version"], 1)
        self.assertTrue(self.client.custom_info["capabilities"]["lines"])
        self.assertTrue(self.client.custom_info["capabilities"]["boot_entry"])
        self.assertFalse(self.client.custom_info["capabilities"]["update"])

    def test_custom_read_and_stream_update_compatible_tuple(self):
        payload = struct.pack(
            ">IIIHHHHBBI",
            9030, 19990, 18050, 500, 600, 700, 800, 0x0F, 2, 123456,
        )
        self.client.request_custom_reading()
        self.assertEqual(self.client.ser.writes[-1], frame(2, 2, b"\x00"))
        deliver(self.client, frame(2, 2, payload))
        reading = self.client.get_latest_extended_reading()
        self.assertEqual(reading["voltage_v"], 9.03)
        self.assertEqual(reading["current_a"], 1.999)
        self.assertEqual(reading["power_w"], 18.05)
        self.assertEqual(reading["cc1_v"], 0.5)
        self.assertEqual(reading["dm_v"], 0.6)
        self.assertEqual(reading["dp_v"], 0.7)
        self.assertEqual(reading["cc2_v"], 0.8)
        self.assertEqual(reading["detected"], "lightning")
        self.assertEqual(reading["uptime_ms"], 123456)
        self.assertTrue(reading["voltage_valid"])
        self.assertTrue(reading["lines_valid"])
        self.assertTrue(reading["fast_sampling"])
        self.assertTrue(reading["sound_on"])
        self.assertEqual(self.client.get_latest_reading()[:2], (9.03, 1.999))

        streamed = struct.pack(
            ">IIIHHHHBBI",
            5000, 2000, 1000, 0, 0, 0, 0, 0x01, 0, 123656,
        )
        deliver(self.client, frame(2, 5, streamed))
        self.assertEqual(self.client.get_latest_reading()[:2], (5.0, 0.2))
        self.assertFalse(
            self.client.get_latest_extended_reading()["lines_valid"]
        )

    def test_safe_control_packets_and_status(self):
        self.client.enable_custom_stream(200)
        self.assertEqual(
            self.client.ser.writes[-1], frame(2, 3, b"\x01\x00\xc8")
        )
        self.client.disable_custom_stream()
        self.assertEqual(self.client.ser.writes[-1], frame(2, 3, b"\x00"))
        self.client.set_custom_settings(sampling=True, sound=False)
        self.assertEqual(
            self.client.ser.writes[-1], frame(2, 4, b"\x01\x00", p1=1)
        )
        self.client.request_custom_settings()
        self.assertEqual(self.client.ser.writes[-1], frame(2, 4, b"\x00"))
        deliver(self.client, frame(2, 4, b"\x01\x00"))
        self.assertEqual(
            self.client.custom_settings,
            {"sampling_fast": True, "sound_on": False},
        )
        self.client.start_diode_test("typec")
        self.assertEqual(self.client.ser.writes[-1], frame(2, 6, b"\x00", p1=1))
        self.client.abort_diode_test()
        self.assertEqual(self.client.ser.writes[-1], frame(2, 6, b"\x00", p1=3))
        self.client.set_diode_mode(False)
        self.assertEqual(self.client.ser.writes[-1], frame(2, 6, b"\x00", p1=4))
        self.client.set_plug_detection(True)
        self.assertEqual(self.client.ser.writes[-1], frame(2, 6, b"\x00", p1=5))
        self.client.go_to_page(3)
        self.assertEqual(self.client.ser.writes[-1], frame(2, 7, b"\x03", p1=1))
        self.client.beep()
        self.assertEqual(self.client.ser.writes[-1], frame(2, 7, b"\x00", p1=2))
        deliver(self.client, frame(2, 7, b"Y", p1=2, p2=1))
        self.assertEqual(
            (self.client.last_custom_status["command"],
             self.client.last_custom_status["p1"],
             self.client.last_custom_status["ok"]),
            (7, 2, True),
        )

    def test_diode_results_and_corrupt_frame_recovery(self):
        result = bytes((2, 1, 2, 1, 2)) + struct.pack(">HBHB", 650, 0, 0xFFFF, 3)
        bad = bytearray(frame(2, 6, result))
        bad[7] ^= 1
        oversized = b"\xda\xff\xff\x02\x06\x00\x00\x00"
        deliver(
            self.client,
            b"noise" + oversized + bad + frame(2, 6, result),
            9,
        )
        self.assertIsNotNone(self.client.diode_results)
        self.assertEqual(self.client.diode_results["state"], "done")
        self.assertEqual(self.client.diode_results["kind"], "typec")
        self.assertEqual(self.client.diode_results["detected"], "lightning")
        self.assertEqual(self.client.diode_results["port_mode"], "diode")
        self.assertEqual(self.client.diode_results["samples"][0]["pin"], "RX2+")
        self.assertEqual(
            self.client.diode_results["samples"][0]["verdict"], "value_ok"
        )
        self.assertEqual(
            self.client.diode_results["samples"][1]["verdict"], "open_bad"
        )
        malformed = bytes((2, 1, 0, 1, 3))
        deliver(self.client, frame(2, 6, malformed))
        self.assertEqual(len(self.client.diode_results["samples"]), 2)

    def test_stock_traffic_after_unanswered_probe(self):
        self.client.probe_custom()
        self.assertIsNone(self.client.custom_info)
        deliver(self.client, frame(4, 5, struct.pack(">II", 10000, 5000)))
        self.assertEqual(self.client.get_latest_reading()[:2], (5.0, 1.0))
        self.assertIsNone(self.client.custom_info)

    def test_reject_invalid_controls(self):
        with self.assertRaises(ValueError):
            self.client.enable_custom_stream(9)
        with self.assertRaises(ValueError):
            self.client.enable_custom_stream(60001)
        with self.assertRaises(ValueError):
            self.client.set_custom_settings(sampling=2)
        with self.assertRaises(ValueError):
            self.client.start_diode_test("unknown")
        with self.assertRaises(ValueError):
            self.client.go_to_page(34)


if __name__ == "__main__":
    unittest.main()

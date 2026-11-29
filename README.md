# Qianli iBridge A3 PC Monitor

View and log live voltage, current, and power from the Qianli iBridge A3 USB tester (Tail-YCS).

[Launch the Web Monitor](https://creased.github.io/Qianli-iBridge-A3-Monitor/web/)

See screenshots of the [web monitor](demo_web.png) and [desktop monitor](demo.png).

The web monitor and standalone overlays require a browser with Web Serial support.

## Stream overlays

Open the [power overlay](https://creased.github.io/Qianli-iBridge-A3-Monitor/web/overlay.html), [pin readings overlay](https://creased.github.io/Qianli-iBridge-A3-Monitor/web/overlay.html?view=pins), or [combined overlay](https://creased.github.io/Qianli-iBridge-A3-Monitor/web/overlay.html?view=both).

### Screenshots

The overlays are shown with simulated readings.

| | |
|:---:|:---:|
| <img src="docs/overlays/power.png" alt="Voltage, current, and power meters with a live graph" width="340"><br>Power | <img src="docs/overlays/pins.png" alt="USB-C diode readings in A and B rows" width="340"><br>USB-C pin readings |

[Combined screenshot](docs/overlays/combined.png)

### OBS setup

1. Run `python serve_overlay.py` and open the [local Web Monitor](http://127.0.0.1:8765/?obs=1) in a Web Serial browser. Connect the tester and keep the tab open.
2. Add a **Browser** source in OBS. Leave **Local file** unchecked, copy the link for your view into the URL field, and set the width and height.

| Browser source URL | Width × height |
| --- | --- |
| [Power](http://127.0.0.1:8765/overlay.html?obs=1) | 480 × 260 |
| [Pin readings](http://127.0.0.1:8765/overlay.html?obs=1&view=pins) | 480 × 500 |
| [Combined](http://127.0.0.1:8765/overlay.html?obs=1&view=both) | 520 × 600 |

Use 800 × 400 for a side-by-side combined view. Append `&graph=0` to hide the chart. If the port is in use, run `python serve_overlay.py --port 8766` and update the URLs.

Power works with stock and custom firmware. For pin readings, choose **Detect Custom** and run a USB-C or Lightning diode test in the Web Monitor. Each USB-C VBUS contact displays the same reading.

## Desktop and Python

Install the serial dependency with `python -m pip install pyserial`.

### Desktop monitor

The desktop monitor shows live measurements and a scrolling history graph. It requires Tkinter.

```bash
python visual_monitor.py COM5
```

Replace `COM5` with your serial port, such as `/dev/ttyUSB0` on Linux.

### Python API

```python
from QianliClient import QianliClient

client = QianliClient("COM5")
if client.connect():
    client.enable_stream()
    voltage, current, time = client.get_latest_reading()
    print(f"Voltage: {voltage} V, Current: {current} A")
```

## Custom firmware

The stock 8-byte voltage/current stream remains the default. To use the
additional measurements, choose **Detect Custom** in the web monitor, then
**Start extended stream** for continuous readings. In the desktop monitor,
choose **Detect Custom Firmware** to switch streams automatically. The tools
send the extension probe only when requested.
A `CFW1` reply enables the custom controls; a stock tester continues with
its original stream.

The custom firmware adds a 26-byte reading with measured power, CC1, D-,
D+, CC2 and status flags. The web monitor also provides settings, diode
tests, page selection and a beep control. The Python client exposes the
same commands through its `QianliClient` methods.

The command-line client can query the extension without starting a stream:

```bash
python QianliClient.py COM5 custom-info
python QianliClient.py COM5 custom-read
```

---

## Protocol Documentation

The reverse-engineered protocol specifications for the serial communication.

**Connection Parameters:** USB Serial, 115200 baud, 8N1.

### Packet Structure
The protocol uses a fixed-header, variable-length packet format.

| Offset | Field        | Type        | Size | Description                                   |
| ------ | ------------ | ----------- | ---- | --------------------------------------------- |
| 0      | **Magic**    | `uint8`     | 1    | Constant `0xDA`                               |
| 1      | **Length**   | `uint16_le` | 2    | Size of the **Payload** buffer (Little Endian)|
| 3      | **Model**    | `uint8`     | 1    | Device Mode / Target (e.g., `0x04`)           |
| 4      | **Command**  | `uint8`     | 1    | Command ID (e.g., `0x05`)                     |
| 5      | **Param 1**  | `uint8`     | 1    | Parameter 1 (Usually `0x00`)                  |
| 6      | **Param 2**  | `uint8`     | 1    | Parameter 2 (Usually `0x00`)                  |
| 7      | **Checksum** | `uint8`     | 1    | XOR of all **Payload** bytes (0 if Len=0)     |
| 8      | **Payload**  | `bytes`     | Len  | Variable length data                          |

### Control Commands
- **Enable Data Stream:** `Model 04` `Cmd 05` `Payload 00`
- **Disable Data Stream:** `Model 04` `Cmd 05` `Payload 01`

### Data Stream Payload Format
When enabled, the device responds to `Model 04 Cmd 05` with an 8-byte payload.

| Offset | Field       | Type        | Size | Scaling Factor                 |
| ------ | ----------- | ----------- | ---- | ------------------------------ |
| 0      | **Current** | `uint32_be` | 4    | `Value / 10000.0` = **Amperes**|
| 4      | **Voltage** | `uint32_be` | 4    | `Value / 1000.0` = **Volts**   |

*Note: All data values in the payload are Big Endian.*

### Custom firmware extension

Custom firmware uses model `02`. Its data replies have `Param 2 = 00`;
status replies have `Param 2 = 01` and a one-byte `Y` or `N` payload.

| Command | Purpose |
| --- | --- |
| `02/01` | Identify custom firmware and report capabilities |
| `02/02` | Read one extended measurement |
| `02/03` | Start or stop the extended stream; samples arrive as `02/05` |
| `02/04` | Get or set fast sampling and sound |
| `02/06` | Run or inspect Type-C and Lightning diode tests |
| `02/07` | Select a tester page or beep |

The 26-byte extended measurement uses big-endian multi-byte fields:

| Bytes | Field | Conversion |
| --- | --- | --- |
| 0-3 | VBUS | millivolts / 1000 = volts |
| 4-7 | IBUS | 0.1 mA units / 10000 = amperes |
| 8-11 | Power | milliwatts / 1000 = watts |
| 12-19 | CC1, D-, D+, CC2 | four 16-bit millivolt values |
| 20 | Flags | bit field described below |
| 21 | Detected | 0 none, 1 Type-C, 2 Lightning |
| 22-25 | Uptime | milliseconds |

Flag bits are `0x01` valid VBUS, `0x02` valid line voltages, `0x04` fast
sampling, `0x08` sound on, `0x10` diode mode and `0x20` test running.

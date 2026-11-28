# Qianli iBridge A3 PC Monitor

A reverse-engineered Python client, graphical desktop application, and web-based visualization tool for the Qianli iBridge A3 USB Tester (Tail-YCS).

## Overview
The Qianli iBridge A3 lacks native PC connectivity out of the box. This project reverse-engineers the serial protocol over USB to enable real-time tracking, logging, and visualization of voltage and current data.

### 1. Web Monitor (Web Serial)
The quickest way to get started. A lightweight web interface that connects to the tester through Web Serial.

**[Launch the Web Monitor](https://creased.github.io/Qianli-iBridge-A3-Monitor/web/)**

*Note: Requires a browser with Web Serial support.*

![Web Monitor Demo](demo_web.png)

### 2. Desktop Visual Monitor
A Python-based desktop application providing a digital multimeter-style GUI and a scrolling history graph.

![Desktop Monitor Demo](demo.png)

### 3. Python API
A simple, reusable `QianliClient` class that allows developers to integrate real-time readings into their own automation or testing scripts.

---

## Installation (Desktop & API)

1. Ensure Python 3.x is installed.
2. Install the required dependencies:
   ```bash
   pip install pyserial
   ```

The desktop GUI also needs Tkinter available in the Python installation.

## Usage

### Desktop GUI
Launch the visual monitor by passing your device's COM port as an argument:
```bash
python visual_monitor.py COMx
```
*(Replace `COMx` with your specific serial port, e.g., `COM5` on Windows or `/dev/ttyUSB0` on Linux).*

### Python Implementation
To use the underlying library directly within your own scripts:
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

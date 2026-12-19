# doimus-tuya

Doimus plugin for Tuya / Smart Life devices (lights, switches, sensors, thermostats, air conditioners, locks, cameras, doorbells and more) over the cloud, the LAN, or both.

Reversible air conditioners (categories `infrared_ac`, `kt`, `ktkzq`) register as `air_conditioner` with the same climate controls as thermostats. Heaters and boilers (`qn`, `wk`, `wkf`, `bgl`, `ntq`, `rs`, `znrb`, `infrared_waterheater`) register as `water_heater`. Robot window cleaners (`ccjqr`) register as `vacuum`, `infrared_airpurifier` as `air_purifier`, humidifiers (`infrared_humidifier`, `jsq`) as `humidifier`, water valves (`sfkzq`) as `valve`, and weather stations (`qxj`) as `weather_station`.

Note: Tuya uses two account logins — an IoT project at iot.tuya.com (device list, state, local keys; never expires) and an account link via a QR scan in Smart Life (camera motion images, battery; renews itself). You need both. The Smart Life email/password is also used to wake battery cameras on live view: the wake is published on the app's MQTT broker, so login must succeed with the configured country code or the camera stays asleep. The last frame of a live view is kept as the camera's still image, so the card and detail preview show it after you close the stream.

## Setup

1. Create an IoT project at [iot.tuya.com](https://iot.tuya.com) (Development Method → Smart Home), then **Link devices by app account** using your Smart Life email/password. Note the Access ID and Access Secret.
2. Subscribe the Service APIs: Authorization Token Management, Device Status Notification, IoT Core, IoT Video Live Stream, Camera Service, Smart Home Scene Linkage.
3. Link the account for cameras: Smart Life → Me → Account and Security → User Code; put it in **Tuya User Code**, then tap **Refresh link** and scan once. The credential renews itself indefinitely.

## Config

| Field | Source / notes |
|---|---|
| Mode | `Local + Cloud` (default) unless you want cloud only |
| Access ID / Access Secret | your IoT project |
| Account email / password | your Smart Life login |
| Country code | account region (49 Germany, 1 US, 44 UK) |
| App | `Smart Life` (or Tuya Smart) |
| Tuya User Code | Smart Life User Code, for the camera account link |
| Expose home scenes | Off by default. Turn on to add Smart Life scenes (e.g. "Open all") as switches |

## Credits

Doimus-native port of [`@0x5e/homebridge-tuya-platform`](https://github.com/0x5e/homebridge-tuya-platform) (MIT); local protocol byte-compared against [tinytuya](https://github.com/jasonacox/tinytuya) (MIT); WebRTC signalling ported from [go2rtc](https://github.com/AlexxIT/go2rtc) (MIT); app-broker wake from [tuya-ipc-p2p-sdk](https://github.com/roquerodrigo/tuya-ipc-p2p-sdk) (MIT); [pytapo](https://github.com/JurajNyiri/pytapo) (MIT) as protocol reference.

## License

MIT — see [LICENSE.md](./LICENSE.md).

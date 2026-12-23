# SoundMesh 3

**中文** | [English](#english)

把电脑、手机、平板变成一套**同步播放的音响**：电脑放什么，所有设备就同时、无损地一起放。
不用装软件，不用账号，打开网页、扫二维码就能用。

👉 **开始使用：https://alloong.github.io/soundmesh/**

## 特色

- **连得稳**：每台设备只建一条连线（声音和对时各走一条通道，互不卡住）；主通道和备用通道同时尝试，谁先通用谁；一定要收到控制端回应才算连上；5 秒收不到回应就整个重连；直接连失败会改走中继服务器；同一台设备开两个分页，新的接手、旧的自动停下；旧版网页连不进新版的房间。
- **声音无损**：48kHz / 16 位，传送时不压缩；音效选“原声”时完全不处理。两台设备的时钟快慢差，只在最安静的地方加减一个采样点，其余采样点原封不动。
- **对得齐**：每个采样点都排在同一个时间播放，设备之间误差通常在 1 毫秒以内。
- **自动校准**：用一个麦克风（电脑或任何一台手机）听各设备轮流发出的校准音，自动补偿每台设备的喇叭、蓝牙延迟和距离。
- **自动平衡音量**：平常按画布上离你的距离调整（近的调小、和最远那台一样大声）；校准或按「🔊 只平衡音量」时，在你的位置用麦克风实际量每台有多大声，连喇叭本身大小声的差别也补上。只会调小、不会放大，不影响音质；每台的「音量」滑杆是你手动的偏好，叠在上面。
- **摆位置**：在画布上把设备拖到实际位置，可选“房间”或“桌面”两种比例；没校准时会按距离自动补偿。
- **饱满音效**（原声 / 饱满 / 更强）：低音交给最有力的那台（通常是电脑），手机、平板让出低音，避免几台互相抵消变“空”；小喇叭用泛音补低音感；视频太小声会自动加大，有限幅不爆音。零延迟，不影响同步；选“原声”就完全不处理，校准时自动关闭。
- **逐字卡拉 OK 歌词**：装了扩展，在 YouTube Music 放歌就会自动显示，平板、手机也同步逐字填色。先找真逐字歌词（[AMLL TTML DB](https://github.com/amll-dev/amll-ttml-db)，CC0；以及 LRCLIB 的逐字版本），拿 LRCLIB 的逐句歌词核对版本、自动补正片头长短；没有逐字时间就用逐行高亮；画面是黑胶唱盘（封面、唱臂、波形、进度条，扩展 1.5 版可直接切歌），手机、平板按「🎤 打开歌词唱盘」也有；按 D 或网址加 `?lydebug` 看同步调试数据；也可以自己导入 LRC、增强 LRC、TTML、JSON；找不到就读取 YouTube Music 自己的歌词、按每句长短估计时间，再用电脑浏览器里免费的语音识别（Whisper，第一次用要下载模型）听歌手唱到哪句，自动跳到那一句（点一下正在唱的那句也可以校正）。歌词按你**实际听到**的时间显示：扣掉缓冲、每台设备的延迟和校准时量到的实际出声延迟（喇叭、蓝牙、距离），暂停时等缓冲里的声音放完才停。歌词不是你选的语言就逐句翻译（右上角选语言，预设简体中文）。

## 怎么用

1. **电脑**用 Chrome 或 Edge 打开 https://alloong.github.io/soundmesh/，按「用这台电脑开房间」。
2. **手机、平板**扫屏幕上的二维码（或按右上角「📱 扫码加入」放大），按「**加入并开启声音**」。
   手机画面会显示 5 个步骤（连上 → 确认 → 对时 → 声音 → 接收），哪一步卡住一看就知道。
3. 电脑按「**共享电脑声音**」，选正在放歌的分页，并打开「**同时共享分页音频**」。
4. 在左上角把设备拖到实际位置；想要更准就用右下角的「**开始校准**」（录音设备放在你听的位置，约 1–2 分钟，期间请保持安静）。

### 小提示

- 所有设备最好连同一个 Wi-Fi；播放时手机屏幕保持亮着、留在网页里（网页会尽量让屏幕常亮）。
- 如果某支手机本身开热点给电脑上网，那支手机可能连不稳（安卓浏览器不会走热点那张网卡直接连），会自动改走中继，但会用掉手机流量。
- 安装 [`extension/`](extension) 里的 SoundMesh 扩展（[下载 zip](soundmesh-extension.zip)，解压后在 `chrome://extensions` 开开发者模式、加载已解压的扩展程序）：在影片分页按扩展图标送声音就不会出现「正在共享」提示条，也才能显示 YouTube Music 的歌词。
- 有问题时按控制端右下角的「📋 诊断资料」，把内容复制给开发者。

## 项目结构

| 位置 | 内容 |
|---|---|
| `index.html` | 网站本体（由 `source/` 自动生成的单一文件） |
| `source/` | 源代码：`net.js` 连接、`player.js` 播放、`capture.js` 抓声音、`calib.js` 校准、`lyricfmt.js` 歌词格式、`stage.js` 歌词唱盘画面、`lyrics.js` 歌词、`app.js` 界面 |
| `extension/` | Chrome 扩展（送分页声音不出现提示条、读取 YouTube Music 正在放的歌和歌词、视频画面延后） |
| `android/` | 安卓 App 外壳（打开网站）；旧版的“手机当控制端”功能还没搬到第 3 版 |

重新生成网站：`python3 source/build.py`（会覆盖根目录的 `index.html`）。

---

<a id="english"></a>

# SoundMesh 3 (English)

[中文](#soundmesh-3) | **English**

Turn your computer, phones and tablets into **one synchronized speaker system**: whatever the computer plays, every device plays at the same moment, losslessly.
No apps, no accounts. Open a web page, scan a QR code, done.

👉 **Start here: https://alloong.github.io/soundmesh/**

## Highlights

- **Reliable connection**: one link per device (audio and clock sync travel in separate channels so neither blocks the other). Main and backup channels race and the first to connect wins. A device only counts as connected after the host replies; 5 seconds of silence triggers a full reconnect; a failed direct link falls back to a relay (TURN) server. Two tabs on one device: the newer takes over and the older stops. Old pages can't join new rooms.
- **Lossless audio**: 48 kHz / 16-bit PCM sent uncompressed; with sound set to Original it is played untouched. Clock drift between devices is absorbed by adding or removing a single sample at the quietest point; every other sample is passed through untouched.
- **Sample-accurate sync**: every sample is scheduled against a shared clock, so devices typically stay within 1 ms of each other.
- **Auto calibration**: one microphone (the computer's or any phone's) listens while each device plays its own calibration signature, then compensates each device's speaker, Bluetooth and distance delay.
- **Auto volume balance**: by default each device's level follows its distance from you on the canvas (nearer devices are turned down to match the farthest one). During calibration, or with "🔊 只平衡音量" (balance volume only), the microphone at your seat measures how loud each device really is, so differences between speakers are corrected too. It only ever turns devices down, never boosts, so quality is untouched; each device's volume slider is your manual preference on top.
- **Placement canvas**: drag devices to where they really are, in a "room" or "desk" scale. Until you calibrate, delays are estimated from distance.
- **Fuller sound** (Original / Full / Stronger): the strongest device (usually the computer) carries the bass while phones and tablets leave it out, so the devices don't cancel each other; small speakers get harmonics that suggest the missing bass; quiet videos are raised automatically with a limiter. Zero added latency, off in Original and during calibration.
- **Word-by-word karaoke lyrics**: with the extension installed, play a song in YouTube Music and lyrics fill in word by word, on the host and every device. True word timing comes from [AMLL TTML DB](https://github.com/amll-dev/amll-ttml-db) (CC0) and LRCLIB's word-synced entries, checked against LRCLIB's line-synced lyrics to correct for different intros; songs without word timing fall back to line highlighting; shown on a turntable stage (cover, tonearm, waveform, seek bar, and track controls with extension 1.5) on the host and devices; press D or add `?lydebug` for sync debug output; you can also import LRC, enhanced LRC, TTML or JSON; if none exist, YouTube Music's own lyrics are read and timed by line length, then a free in-browser speech recognizer (Whisper, downloaded once) listens to which line is being sung and snaps the lyrics to it (clicking the sung line also corrects it). Lyrics follow what you actually hear: buffer, per-device delay and each speaker's real output latency measured during calibration are subtracted. Lines in another language are translated (choose the language at the top right; default Simplified Chinese).

## How to use

1. On a **computer**, open https://alloong.github.io/soundmesh/ in Chrome or Edge and click "用这台电脑开房间" (create a room).
2. On each **phone or tablet**, scan the QR code (or click "📱 扫码加入" in the top bar for a big one) and tap "**加入并开启声音**" (join & enable sound).
   The phone shows 5 steps (connected → confirmed → clock synced → sound on → receiving), so you can see exactly where it is stuck.
3. On the computer, click "**共享电脑声音**" (share computer audio), choose the tab that is playing, and turn on "**Also share tab audio**".
4. Drag the devices to their real positions in the top-left panel. For best accuracy, run "**开始校准**" (calibrate) in the bottom-right panel: put the recording device where you listen and keep the room quiet for 1–2 minutes.

### Tips

- Keep all devices on the same Wi-Fi, and keep phone screens on with the page open while playing.
- A phone that is itself the hotspot for the computer may not connect directly (Android browsers don't use the hotspot interface); it falls back to a relay, which uses mobile data.
- Install the SoundMesh extension from [`extension/`](extension) ([download zip](soundmesh-extension.zip); unzip, enable Developer mode in `chrome://extensions`, then "Load unpacked"). Sending audio with the extension button avoids Chrome's "sharing this tab" bar, and the extension is required for YouTube Music lyrics.
- If something goes wrong, click "📋 诊断资料" (diagnostics) at the bottom right of the host page and share the text.

## Repository layout

| Path | Contents |
|---|---|
| `index.html` | The app (a single file generated from `source/`) |
| `source/` | Source code: `net.js` connection, `player.js` playback, `capture.js` audio capture, `calib.js` calibration, `lyricfmt.js` lyric formats, `stage.js` turntable lyric view, `lyrics.js` lyrics, `app.js` UI |
| `extension/` | Chrome extension (no sharing bar, reads YouTube Music's current song and lyrics, delayed video picture) |
| `android/` | Android app shell (opens the site); the old phone-as-host feature has not been ported to version 3 |

Rebuild the site: `python3 source/build.py` (overwrites `index.html` at the repo root).

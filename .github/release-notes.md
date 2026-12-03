## What's new in 1.3.0

- **Kho riêng (Vault).** A private folder for videos you want to keep apart.
  - Re-encodes to **HEVC** or **AV1** with the picture practically unchanged (VMAF-checked): typical 1080p web video ends up about 30–40 % smaller with HEVC, 45–55 % with AV1. If it can't stay that good, or saves under 10 %, the original is kept.
  - Optional **4-digit PIN lock** with AES-256 encryption, a recovery code for other PCs, and auto-lock when idle, asleep or when Windows locks.
  - Plays right away in the app and on your iPhone (Remote page), with no decrypted copy on disk.
  - **Lưu thẳng vào Kho riêng** in the download dialog sends a download straight into the vault, with no copy left in the download folder.
- **Live RTX status in the player.** The badge now lights up only while the GPU is really enhancing: *Nâng nét RTX · 720p→1080p*, *Khử nhiễu RTX* at 1:1, or *RTX nghỉ* with the reason in the tooltip.
- **Smoother playback.** If RTX Video runs the GPU flat out and frames are missed (for example 1080p60 in fullscreen), enhancement pauses for that video on its own.

## What's new in 1.2.2

- **Faster downloads.** Each video now uses several connections at once, like IDM.
  - HLS segments (TS, fMP4, AES-128) download in parallel and are joined on your PC; large MP4 files are split into ranges.
  - On a test server capped at 2 MB/s per connection: AES-128 HLS 5× faster, a 148 MB MP4 7× faster.
  - Backs off automatically when a site limits connections. New setting: **Số kết nối mỗi video** (Tự động / Ít / Nhiều).
- **ViSUBLY Grabber 1.2.0** (reload the extension in `chrome://extensions` after updating).
  - Marks the video that is playing now; reloading the page clears the list; videos from the previous page move to *Đã thấy trước đó*.
  - Finds hidden playlists (service workers, renamed files, iframes) and notices DRM. Turn off **Dò video ẩn** at the bottom of the popup if a site misbehaves.
  - **Không thấy video? Chẩn đoán** explains why nothing shows and copies a report without cookies or full links.

## What's new in 1.2 (1.2.1)

- **Nâng cấp video (Upscale video) tab.** Turn a 360p / 480p video into a sharper 720p–4K copy, one video at a time.
  - Uses RTX Video Super Resolution on NVIDIA RTX cards, and GPU filters on any PC.
  - Picks the best setup for your PC automatically and shows live GPU / CPU / disk stats.
  - Lets you test a short clip with a before/after slider first.
  - Asks before closing while a video is being upscaled.
- Bundles **FFmpeg 8.1** (also used by the downloader and the iPhone Remote).

## Install (Windows 10/11)

1. Download **`ViSUBLY-Setup-x.y.z.exe`** below and run it. If you cloned the repo, double-clicking **`Install-ViSUBLY.cmd`** does the same: it downloads and checks the latest installer, then runs it.
2. The installer isn't code-signed yet. If Windows shows *"Windows protected your PC"*, click **More info → Run anyway**.
3. Install the Chrome extension: in ViSUBLY open **Cài đặt → Kết nối Chrome → Mở thư mục extension** (Settings → Connect Chrome → Open extension folder). Then in Chrome go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, select that folder, and enter the 6-digit code shown in the app.

Prefer not to install? Use **`ViSUBLY-Portable-x.y.z.exe`**.

Check the downloads against **`SHA256SUMS.txt`**:
`Get-FileHash .\ViSUBLY-Setup-x.y.z.exe -Algorithm SHA256`

See the [README](https://github.com/ndd2505/ViSUBLY#readme) for features and screenshots.

# ViSUBLY — Ghi chú bàn giao (kết thúc Giai đoạn 1 · v1.0)

> Cập nhật: 2026-12-03 · Nhánh chính: `main` · App: **Visubly Studio 1.3.0** · Extension: **ViSUBLY Grabber 1.2.0** · Release: GitHub Actions khi push tag `v*`

Tài liệu này dành cho phiên làm việc tiếp theo (người hoặc AI) để nắm nhanh trạng thái và làm tiếp tính năng mới.

---

## 1. Quy tắc làm việc (bắt buộc)

- **Luôn trả lời người dùng bằng tiếng Việt.**
- **Lập kế hoạch theo giai đoạn trước, chờ duyệt rồi mới sửa code** với mọi yêu cầu không nhỏ. Được phép đọc/khảo sát; không sửa, không build cho tới khi người dùng duyệt. Bug nhỏ, rõ ràng và người dùng yêu cầu sửa trực tiếp thì sửa ngay.
- **Sau khi sửa code app phải build lại**: `npm.cmd run package:win` (từ `D:\Projects\ViSUBLY`).
- Không tắt process không phải do mình mở. Nếu app đang chạy chặn build → báo người dùng.
- Commit trên PowerShell 5.1: viết message ra file rồi `git commit -F <file>` (truyền chuỗi có dấu nháy trực tiếp sẽ hỏng). Message kết thúc bằng dòng `Co-Authored-By: ...` theo hướng dẫn của phiên.
- `git add` theo đường dẫn cụ thể. **Không** add `ViSUBLY_Expo_Source/` (287 MB, có node_modules) và `download-queue.json` ở gốc repo (dữ liệu cũ).
- Dùng subagent khi việc tốn thời gian, tối đa 2–3 agent, **chia file sở hữu không chồng nhau**, agent chính làm vai trò duyệt (xem ảnh chụp, kiểm tra commit).

## 2. Trạng thái hiện tại

**Đã xong và hoạt động**
- Tải video HLS / MP4 / DASH qua engine Python đóng gói thành exe (không cần cài Python).
- Bắt link từ Chrome giống IDM: extension phát hiện luồng → gửi sang app qua cổng localhost có ghép nối mã 6 số → hộp thoại "Tải video này?".
- Gom luồng theo video, đọc độ phân giải + thời lượng + dung lượng ước tính, ẩn video ngắn (mặc định < 2 phút, chỉnh trong Cài đặt).
- Trình phát: phát file/thư mục, phụ đề SRT/VTT (tự nhận UTF-8/UTF-16/Windows-1258), theater/toàn màn hình với thanh điều khiển nổi tự ẩn, phím tắt.
- **Tab Nâng cấp video** (1.2.0, mỗi lần 1 video, tạo file mới cạnh file gốc `<tên>_<1080p>.mp4`):
  - `src/main/upscale-presets.js` (thuần, test bằng `scripts/test-upscale-presets.js`): khả năng từng công nghệ + lý do khoá, dựng chuỗi lọc, ước tính tốc độ/thời gian/dung lượng, độ nặng (`ok|heavy|over` theo tốc độ so với thời gian thực, VRAM card rời, pin), chọn tự động (mức + độ phân giải tốt nhất mà vẫn `ok`). Số tham chiếu `REF_FPS`/`REF_BENCH` đo trên RTX 3060.
  - `src/main/upscale-device.js`: `probe()` (adapters + VSR có thật sự đổi điểm ảnh, encoder phần cứng, Vulkan với chuỗi lọc thật ở 480p, benchmark ~3 s), cache `upscale-device.json` theo GPU/driver/phiên bản; stats trực tiếp (nvidia-smi `-lms 1000`, CPU từ `os.cpus()`, RAM, `statfsSync` từng ổ, pin qua CIM + `powerMonitor`).
  - `src/main/upscale-job.js`: chạy `visubly-upscaler run`, tiến độ/ETA, tạm dừng/tiếp tục/hủy, tự dừng khi GPU ≥ 85 °C (tự chạy lại ≤ 75 °C) hoặc ổ lưu < 5 GB, lỗi thì chạy lại bằng kế hoạch FFmpeg (`fallbackPlan`), chép phụ đề cùng tên; `compare()` cho Thử & so sánh (đoạn 5/10/20 s, 3 cấu hình, ảnh trước/sau PNG trong thư mục tạm).
  - `src/main/upscale-ipc.js`: IPC `upscale:*`, chống ngủ máy + tiến độ trên taskbar, theo dõi an toàn cả khi không mở tab; `closeInfo()` / `cancelForQuit()` cho hộp thoại đóng cửa sổ. Từ bản Kho riêng, **main.js** giữ handler `close` + `app:confirmClose` chung cho Nâng cấp video và Kho riêng; payload `app:close-request` có `kind: "upscale" | "vault"`; hộp thoại chung nằm trong `renderUpscaleCloseDialog` (upscale.js), nhánh `kind === "vault"` hiện số việc + "bản gốc vẫn còn nguyên".
  - Renderer: `src/renderer/upscale.js` (nạp sau app.js, dùng biến toàn cục của nó; nút dùng `data-up`), CSS `.up-*` trong styles.css. Stats và tiến độ vá DOM tại chỗ, không render lại cả trang.
  - `tools/upscaler` (C# .NET 10, Vortice.Direct3D11) → `visubly-upscaler.exe` (`scripts/build-upscaler.ps1`, single-file tự chứa ~10,6 MB): `probe`, `bench`, `run`. VSR qua D3D11 VideoProcessor + extension driver (NVIDIA GUID `d43ce1b3-…` {1,2,1}; Intel VPE — chưa thử máy thật). Texture input NV12 phải có `BindFlags.RenderTarget`. Decoder FFmpeg → NV12 thô (`-fps_mode cfr`) → VSR → encoder FFmpeg (+ tiếng từ file gốc). Lệnh qua stdin: `pause|resume|cancel`; stdin đóng = hủy; con chạy trong job object kill-on-close, ưu tiên thấp.
  - FFmpeg 8.1 (BtbN gpl-shared, `scripts/fetch-ffmpeg.ps1` → `vendor/ffmpeg`, kiểm SHA-256 theo digest GitHub; tag autobuild bị xoá thì lấy `latest` nhánh 8.1) dùng chung cho cả app (`src/main/ffmpeg-path.js`); bản @ffmpeg-installer cũ chỉ còn cho macOS. **libplacebo phải nhận khung đã `hwupload`** (tự upload ở 480p lỗi "No slab"). **Không dùng `nlmeans_vulkan`**: lúc chạy lúc báo "Cannot allocate memory" tuỳ app khác đang dùng GPU; Đẹp nhất dùng `nlmeans=s=2:p=5:r=5` trên CPU.
  - Đo trên RTX 3060 (480p → 1080p): RTX một mình ~94 khung/s, Cân bằng ~65, Đẹp nhất (nlmeans CPU → RTX → cas) ~28 (giới hạn bởi CPU i3-10100F, nên tự động chọn Cân bằng trên máy này); bench VSR ~185, bench FFmpeg ~64.
- **Nâng chất lượng khi phát** (`src/main/video-enhance.js` + main.js + Cài đặt, mặc định BẬT; nhãn trực tiếp và bộ chống giật: `enhance-live.js`, xem §6): dùng VSR của GPU qua Chromium (`NvidiaVpSuperResolution`, `IntelVpSuperResolution`), không xử lý trước. Đã đo trên RTX 3060: chỉ chạy khi video lên **hardware overlay** — bo góc (14px + overflow hidden) ở khung video chặn overlay → khi bật thì `.player-stage.is-enhanced` bỏ bo góc (VSR chạy cả cửa sổ/theater/toàn màn hình khi video phóng to); khi tắt giữa chừng thì `.is-enhance-blocked` bo góc 2px cả `<video>` → tắt ngay không cần khởi động lại. Cờ Chromium chỉ đặt lúc khởi động (`planVideoEnhanceLaunch`, trước app ready): bật → `enable-features`, tắt → `disable-features` (gồm `NvidiaVpTrueHDR`). Nhận diện: `app.getGPUInfo('complete')` + `getGPUFeatureStatus()` → RTX + driver ≥ 531.18 / Intel Arc-Xe; còn lại phát gốc. An toàn: `gpu-guard.json` (`startupPending` — lần mở trước chưa ổn định thì tự tắt; ổn định sau 20 s hoặc khi thoát bình thường), `child-process-gone` GPU → tắt, renderer watchdog rớt khung > 20% trong 15 s → tắt (dự phòng; `droppedVideoFrames` hầu như không tăng với loại giật thật, xem bên dưới); mọi lần tự tắt đều có lý do hiển thị (`disabledReason`). IPC `video:getEnhanceStatus|setEnhance|reportStutter`, sự kiện `video:enhance-changed`, `app:relaunch`. **Không dùng `backdrop-filter` / `mix-blend-mode` cho bất kỳ thứ gì đè lên hình** (1.1.1): nhãn tên video có blur làm video rớt khỏi overlay → VSR tắt mỗi khi thanh điều khiển hiện (tua ở toàn màn hình) và tắt hẳn ở cửa sổ thường; phụ đề (viền hoặc nền tối) thì không ảnh hưởng. `scripts/test-video-enhance.js` quét styles.css để chặn tái phát. Mức tải GPU nên đo bằng util×clock (driver có thể hạ xung khi VSR vẫn chạy: ~30 khi tắt, ~150 khi chạy với video 480p toàn màn hình 1080p). **Đo/kiểm thử cần chạy ngoài sandbox** (sandbox Claude Code làm Chromium rơi về software rendering): A/B bằng `nvidia-smi` (xung nhịp ~210 MHz khi không VSR, ~700–850 MHz + ~+7–9 W khi có).
- Kéo thả toàn cửa sổ (`initDropBridge` trong app.js): thư mục → Thư viện (quét đệ quy; nhiều thư mục gộp qua IPC `media:scanVideoFolders`, id đánh lại, nhóm theo tên thư mục gốc; quét lại giữ đủ các gốc `state.folder.paths`), video → phát như Open with, `.srt/.vtt` → nạp phụ đề, loại khác → thông báo. Đường dẫn lấy bằng `webUtils.getPathForFile`, phân loại file/thư mục bằng IPC `file:kinds`. Lớp phủ "Thả để mở" có watchdog 1 s (tự tắt nếu drag bị huỷ). Main chặn `will-navigate`/cửa sổ mới (trước đây thả file ra ngoài khung trình phát làm cửa sổ chuyển sang file đó). Không nhớ thư mục khi mở lại app (người dùng không muốn).
- Phát hành: `.github/workflows/release.yml` (windows-latest: npm ci → tests → `npm run package:win:ci` → SHA256SUMS → GitHub Release khi push tag `v*`; chạy tay = chỉ artifact). Tên file: `ViSUBLY-Setup-<ver>.exe`, `ViSUBLY-Portable-<ver>.exe`. `Install-ViSUBLY.cmd` (gốc repo) → `scripts/install-windows.ps1`: lấy release mới nhất qua GitHub API, kiểm tra SHA256, chạy bộ cài (`-DownloadOnly` để thử).
- Mở video trực tiếp từ Windows (Open with / app mặc định): bộ cài đăng ký `.mp4 .m4v .mkv .webm .mov`; app nhận đường dẫn lúc khởi động và khi đang chạy (single-instance), tự lấy các video cùng thư mục (không quét thư mục con) để bấm trước/sau; chọn nhiều file → thành playlist; mở `.srt/.vtt` → nạp vào video đang phát. Nút "Mở bằng trình phát khác" dùng hộp thoại Open with của Windows (tránh mở lại chính ViSUBLY).
- Remote iPhone (web/PWA qua Safari, cổng 3588): **ghép nối một lần** — quét QR (link một lần, đổi thành mã thiết bị rồi xoá token khỏi URL) hoặc bấm "Kết nối" trên điện thoại → PC hiện "Cho phép / Từ chối". Mỗi thiết bị có token 64 hex lưu cookie HttpOnly + localStorage trên máy điện thoại, PC lưu sha256 trong `user-data\remote-devices.json`; sống qua khởi động lại. Cài đặt → Remote iPhone: danh sách thiết bị, gỡ từng cái / tất cả, "Tự bật khi mở ViSUBLY" (`remoteAutoStart`, chỉ bật nếu đã có thiết bị). WebSocket `/ws` giờ bắt buộc token. Luồng PIN cũ (app Expo/Swift) vẫn chạy và cũng nhận token lâu dài.
- Giao diện mới: dark mode mặc định + light mode (chọn Tối/Sáng/Theo Windows), logo mới "Vi Screen".
- Bộ cài NSIS chuẩn (chọn thư mục, shortcut, gỡ cài đặt, tiếng Việt/Anh) + bản portable.

**Kho riêng / Vault — GĐ 1a, 1b, 2, 3 + tải thẳng vào Kho, có trong 1.3.0** (đã commit, chưa đẩy/phát hành; chờ người dùng kiểm tra Safari trên iPhone thật; thiết kế đã duyệt, xem §3 "Kho riêng"): lõi (mã hoá, kho, hàng đợi, tự khoá, `visubly-vault://`), toàn bộ UI (`src/renderer/vault.js`: màn Kho riêng + tab Tiến trình, hộp thoại, mục trong Cài đặt, phát trong trình phát), nén AV1/HEVC chọn mức bằng VMAF (`vault-encode.js`), phát Kho trên iPhone (`vault-remote.js`, `vault-hls.js`). Còn lại GĐ 4 (sau: gộp Kho, mã hoá theo cảnh, film grain, AV2). Safari trên iPhone thật chưa kiểm được ở đây.

**Tạm tắt, hiển thị "Sắp có"**
- Phụ đề AI (Whisper/Claude/ChatGPT pipeline). Toàn bộ code demo giả đã bị xóa.

**Máy người dùng**
- App đã cài tại `E:\Visubly Studio`. Thư mục lưu video: `E:\`.
- Chrome nạp extension dạng *Load unpacked* từ `E:\Visubly Studio\resources\browser-extension\chrome`. Sửa nhanh extension có thể chép thẳng vào đây rồi bấm tải lại trong `chrome://extensions`; nhớ build lại bộ cài cho đồng bộ.

## 3. Kiến trúc

```
src/main/main.js            Electron main: cửa sổ, settings, hàng đợi tải, spawn engine, IPC, thông báo, single-instance
src/main/preload.js         window.visublyDesktop (API cho renderer)
src/main/capture-bridge.js  HTTP 127.0.0.1:47653(+1..3): /v1/ping, /v1/pair, /v1/capture, /v1/probe
src/main/airplay-server.js  Remote iPhone (express + ws + bonjour)
src/main/vault-*.js         Kho riêng / Vault: crypto, device, store, jobs, session, encode, hls, remote, ipc (+ giao thức visubly-vault://)
src/renderer/               index.html, theme-boot.js (áp theme trước khi vẽ), app.js (UI vanilla JS), upscale.js, vault.js, enhance-live.js (nhãn nâng nét trực tiếp + chống giật), styles.css, fonts.css
engine/downloader/          hls2mp4.py + hls2mp4_runner.py (bản copy từ D:\Projects\Extracting Video — nguồn gốc chỉ đọc) + fastdl.py (tải song song, của ViSUBLY; test: test_fastdl.py)
browser-extension/chrome/   MV3: background.js, lib/streams.js (gom nhóm, test được bằng Node), popup.*, content.js, app-client.js
build/                      icon.ico/png, installerSidebar.bmp, installerHeader.bmp
scripts/                    build-downloader.ps1, check-app.js, test-capture-bridge.js, test-extension-streams.mjs, after-pack.js
```

**Renderer** (`app.js`): vẽ lại toàn bộ bằng `innerHTML` nhưng **giữ nguyên phần tử `<video>`** (không tạo lại) để không giật/mất fullscreen — đừng phá cơ chế này (`render()`, `renderPlayerWhileFullscreen`, `patchPlayerStage`).

**Tải song song (fastdl.py, 1.2.2)**: một tiến trình `curl --parallel` (dùng lại kết nối) cho mọi đoạn HLS; playlist media được viết lại thành bản local (đoạn, `EXT-X-MAP`, khoá AES-128) rồi ffmpeg chỉ remux từ ổ đĩa; MP4 có Range → chia tối đa 16 phần (≥ 4 MB/phần), ghép lại, kiểm tra đủ byte. Config curl: **mỗi lượt tải một khối, ngăn bằng `next`** (`range` trong config phẳng là tuỳ chọn chung → mọi phần nhận Range cuối; đã dính lỗi này), header/cookie nằm trong file config (không lộ trên dòng lệnh). Lỗi → lượt 2 với ½ kết nối → lượt 3 với 1 kết nối → urllib (báo lỗi khi HTTP ≥ 400; `core.fetch_bytes` dùng curl không `--fail` nên sẽ lưu trang lỗi 404 như dữ liệu) → cuối cùng ffmpeg như cũ. Dừng lượt sớm khi 429/403/503 chiếm ≥ ¼; canh treo 45 s không có byte mới. Ưu tiên `System32\curl.exe`: curl 8.19 của Git treo khi `--parallel` + `--retry` gặp 429. Live / SAMPLE-AES / master → không dùng đường nhanh. Cờ `--no-fast` để tắt. Bench (server 2 MB/s mỗi kết nối, 8 kết nối): HLS .ts 1,3×, fMP4 2,6×, AES-128 5,1×, MP4 148 MB 7× (trùng từng byte).

**Dò video ẩn (sniff.js, extension 1.2.0)**: chạy trong JS world của trang (MAIN, document_start, mọi frame), **đăng ký động** bằng `chrome.scripting.registerContentScripts` (id `visubly-sniff`) để người dùng tắt được (công tắc cuối popup, `storage.local.sniffEnabled`, mặc định bật; tắt = huỷ đăng ký, áp dụng khi tải lại trang). Chỉ đọc: bọc fetch/XHR để nhận playlist theo nội dung (`#EXTM3U`, `<MPD`) khi URL/kiểu bị giấu, bắt DRM (EME) và MSE; gửi qua `postMessage` → content.js → background (`sniffed`/`drm`/`mse`). Background còn gán request của service worker (tabId -1) cho tab theo origin, xoá danh sách khi tải lại trang (`onBeforeRequest` main_frame) và có `diag` cho nút "Chẩn đoán".

**Content script extension**: chỉ chèn nút nổi sau `load` + 1.5 s + idle, gắn vào `<html>` (không vào `<body>`) — tránh làm sập trang Next.js/React đang hydrate.

**Popup extension**: chỉ `<main>` cuộn; `html, body { overflow: hidden }` vì Chrome giới hạn popup 600 px và thanh cuộn cửa sổ sẽ ăn mất lề phải.

### Kho riêng / Vault (`src/main/vault-*.js`; tên "Vault" tiếng Anh, "Kho riêng" tiếng Việt)
Thư mục do người dùng chọn để chuyển video vào và phát từ đó; có thể bật **khoá bằng PIN 4 số**.
- `vault-crypto.js`: file `.vsv` = AES-256-GCM theo khối 64 KiB (header 32 byte `VSV1`|ver|chunkLog2|0|fileNonce16|plainSize u64; nonce = fileNonce[0..4) + u64 chỉ số khối; AAD = header[0..24) + cờ khối cuối) → đọc ngẫu nhiên theo Range để tua; blob nhỏ `VSB1`|iv|ct|tag. Khoá: scrypt(PIN, N=2^15) + HKDF với **bí mật thiết bị 32 byte bảo vệ bằng DPAPI** (`safeStorage`) → chỉ có thư mục Kho thì không dò được PIN 4 số; **mã khôi phục** 160 bit (Crockford base32, 8 nhóm × 4) bọc master key riêng; mỗi video có khoá riêng nằm trong meta đã mã hoá.
- `vault-device.js`: `user-data\vault-device.json` (id/tên máy, bí mật đã DPAPI; giải không được → danh tính mới, cần mã khôi phục) + `AttemptLimiter` (sai PIN lần 5 chờ 30 s, gấp đôi, tối đa 15 phút; giữ qua khởi động lại).
- `vault-store.js`: `visubly-vault.json` (+ `.bak`) = {id, lock: {kdf, devices[≤10]{salt,key}, recovery}, movedFrom}; `items/<id 32 hex>/` — có khoá: `meta.vsm video.vsv thumb.vsb sub-N.vsb` (không lộ tên); không khoá: `meta.json`, `<tên>.<ext>`, `thumb.jpg`, `<tên>.srt`. `.lock` (chủ sở hữu, heartbeat 60 s; cũ sau 3 phút hoặc pid đã chết → chiếm lại; thoát app → `releaseSync`), `.tmp/` (staging, dọn khi mở), `.move.json` + `<đích>/.moving/` khi chuyển Kho. Chọn thư mục: Kho có sẵn → mở; rỗng/chưa có → tạo; có file khác → tạo thư mục con `ViSUBLY Vault`.
- `vault-jobs.js` (`VaultJobs`, chạy lần lượt): nhập (cùng ổ + không khoá + xoá gốc = đổi tên; còn lại chép/mã hoá → kiểm SHA-256 → commit bằng rename → **chỉ sau đó** mới đưa bản gốc vào Thùng rác; xoá lỗi = cảnh báo `trash-failed`, không mất gì), xuất (`.part` + kiểm sha256, tên trùng thêm " (2)"), mã hoá / giải mã tất cả khi bật / tắt khoá, chuyển Kho (cùng ổ đổi tên, khác ổ chép + kiểm; ghi header ở đích = điểm commit; lỗi/crash trước đó → hoàn tác). Khoá Kho giữa chừng → job về `waiting-unlock`, mở khoá thì chạy lại. Định dạng `keep|hevc|av1`, chất lượng `visual|compact`; với HEVC/AV1 các bước là Phân tích chất lượng → Nén (FFmpeg ra fMP4 qua stdout, ghi thẳng vào `EncryptedFileWriter`/file tạm trong `.tmp/` của Kho: không có bản giải mã nào nằm trên ổ) → kiểm tra. Bộ nén lỗi giữa chừng → thử lại bằng bộ nén dự phòng (`fallbackFrom`). Phụ đề chữ nằm trong file được tách thành `.srt`. Kết quả nén không đạt → giữ bản gốc (`keptOriginal` + `reason`).
- `vault-encode.js`: `detectEncoders` (thử thật từng encoder, cache): HEVC `hevc_nvenc|hevc_qsv|hevc_amf|libx265`, AV1 `av1_nvenc|av1_qsv|av1_amf|libsvtav1`, H.264 cho iPhone. Trên RTX 3060: hevc_nvenc, libsvtav1, h264_nvenc (RTX 30 không có AV1 NVENC). **Cấu hình theo sức máy** (`profile` trong thông tin encoder, lưu vào `meta.encode.profile`): NVENC `uhq` khi thử được `-preset p7 -tune uhq` (Turing/RTX 20 trở lên + driver mới) = 10-bit Main10 kể cả nguồn 8-bit, dải q riêng (bắt đầu 30); không được thì `hq` (p6, cấu hình cũ). Đo trên video web 2,5 giờ H.264 1080p 3,7 Mbps, VMAF 95: `hq` ~3.000 kbps (thực tế −14 %), `uhq` ~2.280 kbps (−39 %) ở 63 thay vì 157 fps; SVT-AV1 preset 8 ~1.900 kbps 47 fps, preset 6 ~1.530 kbps 19 fps (i3-10100F). SVT-AV1/x265 theo số luồng CPU (`cpuTier`: < 12 `light` = preset 8, < 16 `medium` = 7, ≥ 16 `strong` = 6, trên 1080p nhanh hơn 1 bậc; x265 `strong` = medium, còn lại fast). `analyze()`: 2–4 đoạn 4 s rải trong video (bỏ 5 % đầu/cuối), mỗi đoạn nén trong bộ nhớ (Matroska qua pipe) rồi đo VMAF với bản gốc (4K đo ở 1080p); tối đa 5 lần thử, tìm mức q lớn nhất có VMAF trung bình ≥ mục tiêu (`visual` 95, `compact` 92) và đoạn tệ nhất ≥ mục tiêu − 4 — khi đã kẹp được hai mức thì **nội suy** chỗ cắt mục tiêu (làm tròn về phía an toàn) thay vì chia đôi (bước 4 cố định từng bỏ phí ~10 % dung lượng). Sau phân tích, job có `encode.predictedTotal` (video mới + phần còn lại của file gốc) → Tiến trình hiện "dự kiến còn khoảng …" ngay khi bắt đầu nén. **Ghép khung khi đo VMAF theo thứ tự khung** (`VMAF_ALIGN = settb=AVTB,setpts=N*40000`), không theo timestamp: mẫu đi qua Matroska có timestamp làm tròn 1 ms nên ở 30 fps libvmaf so khung n với khung n−1 của MP4 gốc → điểm ~75 thay vì ~99 (đã dính lỗi này, có test hồi quy). `keepVerdict`: giữ bản gốc khi mức tốt nhất vẫn thấp hơn mục tiêu > 2 điểm, hoặc file dự đoán > 90 % luồng video gốc. `encode()`: GOP 2 s, HEVC thẻ `hvc1` (Main10 khi nguồn 10-bit hoặc NVENC `uhq`), AV1 luôn 10-bit, giữ thông tin màu HDR, tiếng AAC/MP3 chép thẳng còn lại → AAC (> 6 kênh → 5.1), `-movflags +frag_keyframe+empty_moov+default_base_moof` (có `mfra` cuối file: dùng làm HLS cho iPhone và `sidx` cho trình phát trên máy — Chromium **không** đọc `mfra`).
- `vault-hls.js`: đọc `moov`/`mfra` của file fMP4 trong Kho (kiểm `mfro` ở cuối trước — MP4 thường bị loại sau 1 lần đọc 16 byte) → danh sách fragment của mọi track → playlist HLS byte-range (`EXT-X-MAP` + `EXT-X-BYTERANGE`, gộp fragment thành đoạn ~6 s); `sidxView`/`viewReader` cho trình phát trên máy (xem **Phát**); `toWebVtt` cho phụ đề.
- `vault-remote.js` (`VaultRemote`, gắn vào airplay-server qua `setVaultRemote` trong main.js): danh sách + route cho điện thoại, chỉ khi Kho mở trên PC và bật "Hiện trên iPhone" (`vaultRemote`). Mỗi URL mang khoá ngẫu nhiên đổi khi Kho khoá/mở/đổi thư mục/tắt server (`revoke()`). Cách phát (trang Remote chọn bằng `canPlayType`): `direct` (MP4/MOV H.264/HEVC + AAC, giải mã theo Range), `hls` (fMP4 do Kho nén, không nén lại), `tx` (còn lại: FFmpeg → H.264 NVENC/QSV/AMF/libx264 dạng fMP4, `BoxSplitter` cắt mỗi fragment thành một đoạn HLS, playlist EVENT có `EXT-X-START:TIME-OFFSET=0`). FFmpeg đọc video đã giải mã từ server HTTP chỉ nghe 127.0.0.1 với token dùng một lần; đoạn đã chuyển mã lưu trong `os.tmpdir()/visubly-vault-remote` **mã hoá bằng khoá chỉ có trong RAM**. Đọc trước tối đa 240 s, phiên nghỉ 90 s thì dọn, mỗi lúc một lượt chuyển mã.
- `vault-session.js`: tự khoá sau 5/15/30 phút không dùng (0 = chỉ khi thoát); đang phát video Kho tính là đang dùng; Windows ngủ → khoá ngay; khoá màn hình → khoá (nếu đang có job thì đợi job xong).
- `vault-ipc.js` (`setupVault(ctx)` trong main.js): IPC `vault:getState|reload|selectFolder|inspectFolder|setFolder|forgetKnown|updatePrefs|unlock|unlockRecovery|lock|enableLock|disableLock|changePin|newRecoveryCode|list|prepareImport|encoders|pickSources|import|selectExportDir|export|deleteItems|rename|setResume|readSubtitle|jobs|cancelJob|retryJob|removeJob|clearFinishedJobs|pauseJobs|resumeJobs|setPlayback|touch` — luôn trả `{ok:true,...}` hoặc `{ok:false,error:{code,message,waitMs,failures}}`; sự kiện `vault:state|jobs|locked`. `inspectFolder` trả kế hoạch (same/existing/create/invalid + blocked/warnings: ổ rời, ổ mạng, FAT32, dung lượng trống) để UI hỏi trước khi đổi thư mục; `setFolder(dir, mode)` với mode `open|create|new|move`. Thư mục hệ thống / thư mục cài và dữ liệu của ViSUBLY bị chặn. `vaultDir` chỉ đổi qua `vault:setFolder` (`settings:update` bỏ qua `vaultDir`/`vaultKnownDirs`).
- **Phát**: `<video src>` / `<img src>` = `mediaUrl` / `thumbUrl` lấy từ `vault:list` (`visubly-vault://media/<id>?k=<mediaKey>`, `.../thumb/<id>?k=`). Scheme đăng ký privileged (standard, secure, supportFetchAPI, stream) trước ready; handler giải mã trong bộ nhớ, trả 206 theo Range, `no-store`, không tạo file giải mã tạm. **fMP4 (bản Kho nén, và MP4 phân mảnh giữ nguyên) được phục vụ qua một "file ảo" có `sidx`**: `[0, moov hết) | sidx mỗi track | các fragment]` (bỏ `mfra`, vì offset tuyệt đối của nó sẽ sai và để sidx kết thúc đúng cuối file). Lý do: FFmpeg trong Chromium bỏ qua `mfra`; không có `sidx` phủ hết file thì nó đọc từng `moof` trước khi hiện hình — video 2,5 giờ 4.396 fragment = 4.470 request qua giao thức Kho = 13–16 s (đo thật; có sidx: 0,05 s, phát tại vị trí xem dở 0,8 s). **Phải có sidx cho cả track tiếng**: chỉ có sidx video thì mỗi lần tua Chromium đọc từ điểm tua tới cuối file (đo: 5,3 s/lần tua). Chỉ áp dụng khi fragment đầu dùng offset tương đối (tfhd không có base-data-offset; bản Kho nén luôn vậy nhờ `default_base_moof`), file chưa có sidx, và mọi track có thời điểm cho mọi fragment (thiếu → track đó bỏ ra, video vẫn có). Dựng một lần cho mỗi item (~12 byte/fragment/track), quên khi `mediaKey` đổi. Đang khoá hoặc sai `k` → 403 (Chromium không biết mã 423), đang chuyển Kho → 409, id lạ → 404. **`mediaKey` đổi mỗi lần mở / khoá / mở khoá / gỡ khoá**: Chromium giữ media vừa phát theo URL (~5 phút) và phát lại mà không hỏi handler, nên mỗi phiên cần URL mới. Renderer gỡ `src` video Kho khi nhận `vault:locked` (`vaultUnloadPlayer`) và không đưa video Kho vào "Gần đây" (vị trí xem tiếp lưu trong meta của Kho qua `vault:setResume`). CSP cho `visubly-vault:` ở `media-src`/`img-src` (fetch vẫn bị chặn, cố ý).
- **Renderer `src/renderer/vault.js`** (nạp sau upscale.js, nút dùng `data-vault`, CSS `.vault-*`): app.js chỉ gọi các hook có kiểm `typeof … === "function"` (`renderVaultNavItem`, `vaultEnter/Leave`, `renderVault`, `vaultModalKey`, `renderVaultModals`, `renderVaultSettings`, `vaultOnDrop`, `vaultOnPlayerReplaced`, `vaultRememberPlayback`, `renderVaultPlayerActions`; `check-app.js` kiểm đủ). Mục sidebar riêng giữa hai đường kẻ (badge % khi có việc, ổ khoá khi có khoá); màn hình theo trạng thái: chưa chọn thư mục / không tìm thấy / đang dùng nơi khác / hỏng / đang khoá (ô PIN 4 số tự gửi, đếm ngược khi sai nhiều, mã khôi phục + PIN mới — hiện ngay nếu máy này chưa có PIN) / đang mở (tab Video + Tiến trình, tìm kiếm không dấu, lưới theo nhóm, chọn nhiều để Lấy ra/Xoá, dung lượng trống). Thả file/thư mục khi đang ở màn Kho → hộp thoại "Chuyển vào Kho riêng" (danh sách + trùng lặp + phụ đề, Giữ nguyên/HEVC/AV1 kèm bộ nén thật và `canPlayType`, chất lượng, "Xoá bản gốc", dung lượng cần). Ảnh thu nhỏ: một `<img>` cho mỗi URL, chuyển sang chỗ mới sau mỗi lần render (MutationObserver) nên không nháy. Tiến trình vá DOM tại chỗ (`data-vault-job`, `data-vj-bar`, `data-vj-text`). Phát: đặt `state.player.vault`, `videoUrl = mediaUrl`, phụ đề đầu tiên qua `vault:readSubtitle`, nút "Về Kho riêng"; play/pause của `#mainPlayerVideo` → `vault:setPlayback` (không tự khoá khi đang xem).
- Riêng tư: thư mục có `visubly-vault.json` bị bỏ qua khi quét Thư viện (`scanVideoFolder` → `isVaultFolderSync`), nên danh sách thư mục của Remote cũng không thấy; Kho chỉ lên iPhone qua `/api/vault`. Thông báo/log không ghi tên video.
- **Tải thẳng vào Kho** (công tắc "Lưu thẳng vào Kho riêng" trong hộp thoại Tải video — cả link từ Chrome lẫn link dán; chỉ trong app, popup extension không đổi): hiện khi Kho đã thiết lập (`renderVaultCaptureSwitch` trong vault.js; Kho chưa sẵn sàng → công tắc bị khoá kèm lý do; Kho đang khoá → "sẽ chờ bạn mở khoá"), nhớ lựa chọn lần trước (`downloadToVault`). Bật → `confirmCapture` đặt `item.output = <Kho>/.incoming/<id tải>.mp4` (thư mục ẩn, cùng ổ, không có tên video; segment tạm của engine cũng nằm trong đó) và chụp `item.toVault = {format, quality}` từ cài đặt Kho lúc bấm. Tải xong (`code 0`) → `handOffToVault` → `vaultApi.importDownload` = việc nhập `discardSource` (file nguồn bị xoá hẳn bằng `fs.rm`, không vào Thùng rác; `.incoming` là ngoại lệ duy nhất của kiểm tra `inside-vault`). Trạng thái việc báo về qua `ctx.onDownloadImport` → `item.vault.state` (`queued|running|waiting-unlock|…`): dòng Tải xuống hiện "Đang chuyển / Chờ mở khoá Kho riêng" + nút "Mở Kho riêng" (không có Xem/xoá; "Xoá mục đã xong" và cắt lịch sử bỏ qua dòng này). Xong → dòng lịch sử và file log của lượt tải bị xoá. Lỗi/huỷ → việc bị bỏ khỏi danh sách Kho, file chuyển về thư mục tải (tên thường, không trùng), dòng ghi "Xong · chưa vào Kho riêng" + lý do. Mở lại app (kể cả sau khi tắt đột ngột) → `resumeVaultHandoffs` giao lại các dòng còn dở. Thông báo hệ thống không ghi tên video. Chuyển Kho sang thư mục khác: `.incoming` chỉ bị xoá khi trống; lượt tải còn dở sẽ bị Kho mới từ chối → về thư mục tải. E2E: scratch `run-dl-vault-e2e.js` (20 bước).
- Settings: `downloadToVault` (false), `vaultDir`, `vaultKnownDirs` (≤ 10), `vaultFormat` (`keep|av1|hevc`), `vaultQuality` (`visual|compact`), `vaultRemote` (true), `vaultAutoLockMin` (0/5/15/30, mặc định 15), `vaultLockOnScreenLock` (true), `vaultDeleteOriginal` (nhớ lựa chọn lần trước, mặc định false).
- Kiểm thử E2E (dev, không cần build): chạy `node_modules\electron\dist\electron.exe . --remote-debugging-port=<p>` với `VISUBLY_RUNTIME_DIR` tạm, gọi `window.visublyDesktop.vault.*` và các hàm toàn cục của renderer (`state`, `vs`, `setScreen`, `vaultOnDrop`…) qua CDP, phát `mediaUrl` bằng `<video>`. Muốn kiểm handler thì dùng URL chưa từng nạp (thêm `&n=<số>`), vì bộ đệm media của renderer sẽ trả lời thay. Nén/GPU phải chạy ngoài sandbox.

### Dữ liệu & cài đặt
- Bản cài: `%APPDATA%\Visubly Studio\` → `user-data\settings.json`, `user-data\download-queue.json`, `user-data\capture-tokens.json` (token đã băm), `logs\main.log`.
- Dev (`npm start`): `.runtime/` trong repo. Ghi đè bằng `VISUBLY_RUNTIME_DIR`.
- Settings: `downloadDir`, `maxParallelDownloads` (1–3, mặc định 2), `segmentWorkers` (8), `notifyOnComplete`, `captureBridgeEnabled`, `captureBridgePort` (47653), `ignoreShortVideosSec` (0/30/60/120/300, mặc định 120), `theme` (`dark`|`light`|`system`).

### IPC (main.js)
`airplay:*`, `app:bootInfoSync|getInfo|diskSpace|openExtensionFolder|takeOpenFiles`, `capture:confirm|createPairingCode|dismiss|info|prepareManual|revokeAll`, `dialog:selectVideo|selectVideoFolder|selectSubtitle`, `download:getState|prepare|enqueue|start|cancel|retry|remove|clearCompleted|openOutput|revealOutput|openDir`, `file:exists|readText|readSubtitleText`, `media:toFileUrl|scanVideoFolder|findMatchingSubtitle|openInSystemPlayer`, `settings:get|update|selectDownloadDir`, `window:*`. Sự kiện đẩy xuống renderer: `download:state`, `download:event`, `capture:incoming`, `settings:changed`, `app:open-files`, `airplay:*`. `media:scanVideoFolder(path, {recursive})` — mặc định đệ quy (Thư viện); `recursive:false` khi mở file từ Windows.

**Mở file từ Windows**: `main.js` lấy đường dẫn từ `process.argv` / sự kiện `second-instance` (gom các lần mở cách nhau < 350 ms thành một lô), renderer kéo hàng chờ bằng `app:takeOpenFiles` khi khởi động rồi nghe `app:open-files`. Kiểm thử E2E: chạy `dist\win-unpacked\Visubly Studio.exe --remote-debugging-port=<p> "<file>"` với `VISUBLY_RUNTIME_DIR` riêng rồi đọc `state` qua CDP.

### Remote iPhone (airplay-server.js)
- `GET /` — có cookie/token thiết bị hợp lệ → trang Remote; `?token=<qrToken>` → cấp thiết bị mới, set cookie, redirect `/`; còn lại → trang "Kết nối với ViSUBLY".
- `POST /api/request-pairing {deviceName}` → `{requestId}` (5 lần/phút/IP, tối đa 3 đang chờ, hết hạn 2 phút); `GET /api/pairing-status?requestId=` → `pending|approved(+token, cookie)|denied|expired`; `POST /api/verify-pairing {pin}` (app cũ); `POST /api/session {token}` (khôi phục cookie từ localStorage); `/icon.png`, `/apple-touch-icon.png`.
- Xác thực: token thiết bị (query/path/cookie) hoặc `mediaToken` (chỉ dùng trong URL segment HLS, đổi mỗi lần start). `qrToken` chỉ đổi lấy thiết bị ở `/`.
- Kho riêng: `GET /api/vault` (bắt buộc token thiết bị) → `{available, items[{id,title,group,duration,codecs,direct,thumbUrl,directUrl,hlsUrl,txUrl,subtitles[{index,name,url}],resume}]}`; `GET /api/vault/:key/*rest` (Express 5: `req.params.rest` là mảng) → `VaultRemote.handle`: `thumb/<id>.jpg`, `media/<id>.mp4`, `hls/<id>/index.m3u8`, `sub/<id>/<n>.vtt`, `tx/<id>/index.m3u8|init.mp4|seg-N.m4s`. Sự kiện WebSocket `vault_changed` khi Kho khoá/mở/đổi danh sách. Trang Remote có nhóm "Kho riêng" (🔒), chọn direct → hls → tx theo `canPlayType`, thêm `<track>` phụ đề, xem tiếp từ vị trí đã lưu.
- IPC: `airplay:respondPairing|listDevices|revokeDevice|revokeAllDevices`; sự kiện `airplay:pairing-requested {requestId, deviceName, pin}`, `pairing-resolved`, `pairing-success`, `devices-changed`. Cổng đổi được bằng `VISUBLY_REMOTE_PORT` (test).
- Lưu ý: regex trong trang Remote nằm trong template string của server → phải viết `\\s`, `\\d`, `\\.`.

### README media
Ảnh/GIF trong `docs/media/` được chụp từ **bản đóng gói với dữ liệu demo** (không dùng dữ liệu thật): `node scripts/readme-media/make-demo.js` (tạo clip "Wild Coast" + HLS 3 chất lượng bằng ffmpeg đi kèm) rồi `node scripts/readme-media/capture.js` (chạy `dist\win-unpacked` với runtime riêng ở `D:\ViSUBLY Demo`, điều khiển qua CDP, quay screencast → GIF, giả lập iPhone bằng Chrome headless; tự xoá thư mục demo). Cần build trước. Cửa sổ app sẽ hiện trên màn hình trong ~1–2 phút.

### Cổng nhận link (capture-bridge)
- Chỉ bind `127.0.0.1`; từ chối Origin không phải `chrome-extension://` và Host lạ; body ≤ 64 KB.
- `POST /v1/pair {code}` → token (mã 6 số dùng 1 lần, hạn 5 phút, giới hạn sai 5 lần/phút).
- `POST /v1/capture` (header `X-Visubly-Token`) payload `{url, type, headers{referer,origin,userAgent,cookie}, pageUrl, pageTitle, preferredVariantUrl?, preferredHeight?}`.
- `POST /v1/probe {url,type,headers}` → `{kind, variants[{url,height,resolution,bandwidth,estBytes}], durationSec, isLive, isShort}`; cache 10 phút, 2 probe song song, timeout 30 s, ≤ 3 req/s/client. Chỉ đọc playlist, không tải segment.

### Website (`website/` → visubly.duytheegg.xyz)
- Không phải code app: sửa website **không** cần `package:win`. Chi tiết, lệnh, deploy: `website/README.md`.
- Next.js 16 xuất tĩnh (`out/`), tiếng Việt ở `/`, tiếng Anh ở `/en/` (hai root layout trong `app/(vi)` và `app/(en)`, 404 chung `app/global-not-found.tsx`). Nội dung: `content/dict.ts` (VI + EN), `content/legal.ts` (Chính sách/Điều khoản, có sẵn mục Google Sign-In ghi "Chưa có trong app"), `content/release.ts` (thông tin bản phát hành dự phòng).
- Thiết kế đã duyệt (prototype https://claude.ai/artifact/BL7L9kcZdHr6y4JJv9UyMo): font Be Vietnam Pro, mỗi lần cuộn = một chương (scroll-snap, chỉ desktop), cảnh 3D React Three Fiber (`components/stage/`), các chương Bắt link / Tải / iPhone / Kho riêng dựng lại giao diện thật của app bằng HTML + GSAP (`components/scenes/`). Đổi giao diện app thì cập nhật các bản dựng này cho khớp.
- Chương **Kho riêng** (2026-12-03, `VaultScene.tsx`, `data-stage` 6; các chương sau dời thành 7–9 cả trong `components/stage/Stage.tsx`) + FAQ, JSON-LD `featureList`, mục Kho riêng trong Chính sách (§2, §5, §10, §11) và Điều khoản (§2, §8), ngày cập nhật 03/12/2026. Số liệu dung lượng (HEVC ~30–40 %, AV1 ~45–55 %) là ước tính đã được người dùng duyệt. **Chưa đẩy lên**: push `website/**` lên `main` là CI tự deploy, nên chỉ đẩy cùng/sau bản app có Kho riêng.
- Cloudflare Worker `visubly-site` (`worker/`): `/download/windows|portable` → file .exe của release mới nhất, `/api/latest.json`, `/github`. Lấy tag qua redirect `releases/latest` (không dùng GitHub API); tên file phải giữ dạng `ViSUBLY-Setup-<ver>.exe` / `ViSUBLY-Portable-<ver>.exe` như `release.yml` đang tạo.
- CI `.github/workflows/website.yml`: push `main` có đổi `website/**` → build → test → deploy → smoke test (cần secret `CLOUDFLARE_API_TOKEN` trên repo ViSUBLY, dùng chung token của DuyTheEgg). Là satellite của ndd2505/DuyTheEgg: khi deploy lần đầu phải thêm card, dòng README + ảnh chụp, `docs/satellites/visubly.md` bên repo đó.

## 4. Build & kiểm tra

```powershell
npm.cmd install
npm.cmd run start                 # chạy dev
npm.cmd run check                 # kiểm tra nhanh renderer/main
node scripts/test-capture-bridge.js
node scripts/test-extension-streams.mjs
node scripts/test-remote-pairing.js      # ghép nối iPhone (cổng 3599, thư mục tạm)
node scripts/test-video-enhance.js       # nhận diện GPU + crash guard + nhãn trực tiếp / chống giật (enhance-live.js)
node scripts/test-upscale-presets.js     # tab Nâng cấp video: khả năng, chọn tự động, kế hoạch, ước tính
node scripts/test-vault-crypto.js        # Kho riêng: định dạng mã hoá, PIN/khôi phục, Range, phát hiện file bị sửa
node scripts/test-vault-store.js         # Kho riêng: tạo/mở, nhập/xuất, khoá, mã hoá/giải mã tất cả, chuyển Kho, crash
node scripts/test-vault-session.js       # Kho riêng: tự khoá, sai PIN, khoá thiết bị, Range, settings
node scripts/test-vault-encode.js        # Kho riêng: chọn mức VMAF, tham số encoder, nén HEVC/AV1 thật (cần vendor/ffmpeg; VISUBLY_ENCODE_FULL=0 bỏ phần nén thật)
node scripts/test-vault-remote.js        # Kho riêng trên iPhone: Range, HLS byte-range, chuyển mã (ffprobe đóng vai điện thoại; cần vendor/ffmpeg)
npm run build:vendor                     # FFmpeg 8.1 + visubly-upscaler.exe vào vendor/ (cần .NET 10 SDK)
npm.cmd run package:win           # = build:engine (PyInstaller, cần Python ≥3.10 → .venv-build) + electron-builder
```
Kết quả: `dist\ViSUBLY-Setup-<ver>.exe` (~100 MB), `dist\ViSUBLY-Portable-<ver>.exe`, `dist\win-unpacked\`. Bản phát hành chính thức do GitHub Actions build khi push tag.

Lưu ý: Chrome 158 trên máy **không cho nạp extension qua dòng lệnh** → không tự động hoá test extension trong Chrome thật được; dùng `lib/streams.js` + Node, và render `popup.html` bằng Chrome headless với `chrome.*` giả. Headless dùng thanh cuộn overlay nên không thấy lỗi thanh cuộn kiểu Windows.

## 5. Thiết kế
- Logo (đã chọn **B+C · Vi Screen**): https://claude.ai/artifact/BVNex1AK4pWaAyVeohDDbq — SVG gốc: `src/renderer/assets/brand/visubly-logo.svg` (+ `-small.svg` cho ≤ 32 px).
- Mockup đã duyệt (Home, Downloads, hộp thoại Chrome, Settings, light mode): https://claude.ai/artifact/Vxs76MMJTDVdDLWfB5Vifz
- Token màu — Tối: nền `#0E0C12`, surface `#1A1620`, chữ `#F4F1EA`, nhấn lime `#D7FF61`, vàng `#F5C842`, mint `#7FE0C0`, đỏ `#FF7A6B`. Sáng: nền `#F2EFE8`, surface `#FFFDFA`, chữ/nhấn `#1A1620` (chữ lime trên nút), viền đen 1.5 px + bóng cứng 4 px. Font: Bricolage Grotesque / Geist / Geist Mono (nhúng sẵn).

## 6. Hạn chế đã biết & chưa kiểm chứng

- **Chưa kiểm chứng trên máy thật**: thông báo Windows khi tải xong; phím F11; file HEVC/MKV và âm thanh AC3 (có thể phát không tiếng mà không báo); màn hình thứ hai; nhiều trang web thật khác nhau.
- **Trạng thái nâng nét + chống giật** (`src/renderer/enhance-live.js`, nạp sau vault.js; test thuần trong `scripts/test-video-enhance.js`).
  - **Số đo** (2026-12-03, RTX 3060, driver 610.88, màn 1080p). Driver chỉ xử lý khi hình được vẽ ≥ kích thước gốc và nguồn từ 360p:
    - Vẽ lớn hơn gốc: phóng to (720p30 → 1080p ~45 W, khi tắt ~27 W).
    - Vẽ đúng 1:1: khử vết nén (1080p30 ~111 W; 1080p60 ~150–169 W, sát giới hạn 170 W, thỉnh thoảng lỡ khung: lúc 30 / 15 s, lúc 2 / 20 s).
    - Vẽ nhỏ hơn (kể cả 90 %) hoặc nguồn 240p: GPU ở xung nghỉ dù Chromium vẫn gọi `ToggleNvidiaVpSuperResolution on` ở mọi khung.
    - Chromium tắt VSR khi chạy pin.
  - **Nhãn trong tiêu đề trình phát** (`renderEnhanceChip` → `[data-enhance-slot]`, sửa tại chỗ khi play/pause/resize/ResizeObserver/fullscreen, không vẽ lại `<video>`):
    - "Nâng nét RTX · 720p→1080p" (sáng) khi phóng to; ngưỡng tỉ lệ vẽ/gốc > 1,005, có tính devicePixelRatio.
    - "Khử nhiễu RTX" khi ở 0,995–1,005 (chỉ NVIDIA).
    - "RTX nghỉ" / "RTX tạm nghỉ" (mờ), lý do ở tooltip: hiển thị nhỏ hơn gốc, < 360p, > 1440p, chạy pin, bị bộ chống giật tạm nghỉ.
    - Khi video tạm dừng thì nhãn mờ (`is-paused`). App không đọc được công tắc VSR trong NVIDIA App, nên nhãn dựa trên các điều kiện đã đo.
  - **Bộ chống giật**, cửa sổ 5 s:
    - Đo khung bị lỡ bằng khoảng trống `presentedFrames` của `requestVideoFrameCallback` (`droppedVideoFrames` luôn bằng 0 với loại giật này).
    - Khi VSR đang chạy và video đang phát, đọc tải GPU qua `video:watchGpu` → `nvidia-smi` utilization/power.draw/power.limit mỗi 1 s, chỉ NVIDIA. main.js chỉ chạy `nvidia-smi` khi renderer yêu cầu và tắt khi trang tải lại hoặc app thoát.
    - 2 cửa sổ liền nhau có GPU ≥ 90 % hoặc ≥ 95 % giới hạn công suất, hoặc ≥ 2 % khung bị lỡ → tạm nghỉ VSR cho video đó ở kích cỡ đó: class `is-enhance-blocked` có hiệu lực ngay, không cần khởi động lại. Kèm 1 toast (toast giờ hiện trong phần tử toàn màn hình) và log `Video enhancement guard: …` trong main.log.
    - 2 cửa sổ kiểm lại: nếu nghỉ vì khung lỡ mà bỏ VSR vẫn lỡ (≥ 70 %) thì không phải lỗi của VSR → bật lại và bỏ tiêu chí khung lỡ cho video đó; còn lại giữ nghỉ trong lần chạy này (quay lại toàn màn hình vẫn nghỉ).
    - Đo E2E: 1080p60 1:1 nghỉ sau ~11 s, điện năng 150 → 42 W; 720p phóng to chạy 20 s không bị nghỉ.
  - Từng gặp một lần mỗi loại, chưa tái hiện được: đứng hình 202 ms khi swap chain bị tạo lại (1920 → 1918 px, NV12 → BGRA) và 317 ms ở chế độ cửa sổ khi GPU ở xung nghỉ. Bộ chống giật không thấy được kiểu đứng hình phía GPU này.
  - Script scratch: `rtx/trace-rtx.js` (rVFC + CDP Tracing category `gpu` + nvidia-smi) và `rtx/e2e-rtx.js` (15 bước). Đều phải chạy ngoài sandbox.
- Không có **tạm dừng/tiếp tục** — engine không resume được (thư mục tạm bị xóa, ffmpeg không nối tiếp).
- MP4 không có thời lượng (không kèm ffprobe) → MP4 < 20 MB coi là video ngắn.
- Video trong iframe: nút nổi không biết video nào đang phát → chọn theo điểm.
- Một số trang chỉ lộ URL `blob:` → không bắt được. DRM không hỗ trợ (cố ý).
- Cookie của trang nằm trên dòng lệnh engine và lưu dạng thường trong `download-queue.json`.
- Exe chưa ký số → Windows SmartScreen cảnh báo; engine exe một file có thể bị antivirus nghi ngờ.
- Dung lượng hiển thị theo đơn vị nhị phân (112.5 MB → "~107 MB").
- Mỗi lần chạy engine mất thêm ~1 s (PyInstaller onefile).
- Kho riêng: video đã nén trước bản sửa `sidx` vẫn dùng được (sidx dựng lúc phát, không cần nén lại), nhưng muốn nhỏ hơn với `uhq` thì phải xoá khỏi Kho và chuyển lại bản gốc; phát trên **Safari iPhone thật chưa kiểm chứng** (đã kiểm bằng ffprobe/ffmpeg đóng vai điện thoại); AV1 trên máy này chỉ có SVT-AV1 chạy CPU (chậm hơn thời lượng video với 1080p+); VMAF ít phạt việc làm mịn hạt phim (film grain) nên video nhiều hạt có thể bị mịn đi mà vẫn "đạt"; `test-remote-pairing.js` đôi khi in lỗi bonjour "Service name is already in use" khi server khởi động lại nhanh (không làm test sai, có cả trước bản Kho).

## 7. Việc tiếp theo (đề xuất — mỗi mục cần kế hoạch + duyệt)

0. **Kho riêng**: đã commit trong 1.3.0 (chưa đẩy). Người dùng kiểm tra Safari trên iPhone thật → đẩy commit + tag `v1.3.0` → phát hành; đẩy commit website cùng/sau đó. Sau đó GĐ 4 (gộp Kho, mã hoá theo cảnh, film grain, AV2).
1. **Phụ đề AI** — nối pipeline của `D:\Projects\AI Gen Sub` (WhisperX + dịch) vào màn "Phụ đề AI"; đây là tính năng lớn nhất còn lại.
2. **Gộp `release/v1.0` vào `main`** (PR) sau khi người dùng dùng thử ổn định; quyết định số phiên bản tiếp theo.
3. **Tạm dừng/tiếp tục tải** — giữ segment tạm + manifest tiến độ trong engine.
4. **Bảo mật cookie** — truyền qua `--item-file` thay vì dòng lệnh; mã hoá header trong queue (DPAPI / `safeStorage`).
5. **Ký số code + tự cập nhật** (electron-updater; `latest.yml` đã được tạo khi build).
6. **Phát hành extension** lên Chrome Web Store (hiện là Load unpacked); popup theo dark mode.
7. **Bản Mac** (`npm run package:mac`, cần `.icns`) và **app iPhone** (`ViSUBLY_iOS_Source/`, `ViSUBLY_Expo_Source/` chưa được track; app Expo đang dùng ở `D:\Projects\ViSUBLY-Expo` vẫn đi luồng PIN — nên chuyển sang luồng chờ "Cho phép" qua `/api/pairing-status`). Người dùng hiện chủ yếu dùng **bản web** trên Safari.
8. Kèm **ffprobe** để có thời lượng MP4 / tiến độ % chính xác hơn.
9. Dọn repo: quyết định `ViSUBLY_Expo_Source/` và `download-queue.json` ở gốc (track hay thêm vào `.gitignore`).

## 8. Lịch sử commit Giai đoạn 1 (cũ → mới)

```
304b7b8 WIP snapshot before v1.0 revamp
732935c Add Chrome capture extension and localhost capture bridge
4babfea Vendor downloader engine and add PyInstaller build script
4698c6f Make main process install-ready: data paths, settings, engine, capture
68b99fa Package 1.0.0 with standard assisted NSIS installer and portable build
0d892f2 Apply new Vi Screen logo to app, installer and extension icons
1974284 Fix video player bugs and rework fullscreen/theater overlay controls
49fd70b Add theme setting, manual capture prepare and new desktop IPCs
79996b0 Redesign renderer: dark/light tokens, new Home, Downloads, dialog, Settings
fce39cb Polish downloads header, finished-row meta and pairing refresh
c7bb92a Fix extension crashing Next.js/React sites on load
88cd850 Fix downloads failing when the download folder is a drive root
c9482c7 Probe browser streams in the app: variants, duration, live, previews
45bb8e5 Capture dialog: duration, size per quality, preselected quality
a9218c8 Extension 1.1.0: one card per video with qualities, hide previews
29ffede Use the Vi Screen logo in the extension popup header
3f34521 Fix extension popup losing its right margin when the list is long
cf7de4d Disable the popup download button while qualities are loading
```

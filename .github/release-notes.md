## What's new in 1.12.0

- **The Kho on iCloud Drive.** With iCloud for Windows signed in, add iCloud Drive as a drive of the Kho: **Cài đặt → Kho riêng → Kho trên từng ổ → Thêm Kho trên iCloud Drive** (the Kho needs a PIN first). It stays one Kho with one PIN. Everything is encrypted before it goes up, so Apple only sees locked files: no video names, folder names or covers in the clear.
- **Push up and pull back.** In the ⋯ menu of a folder or a video: **Đẩy lên iCloud…** and **Kéo về máy…**.
  - Videos on the same disk as iCloud Drive move in at once; others are copied up through that disk.
  - The copy on this PC is removed only once iCloud has the whole video.
  - Pulling back downloads the video, copies it to the drive you pick and checks it before the iCloud copy is deleted.
- **Watch a video that is only on iCloud.** **Phát** asks first, downloads the whole video with a percentage (iCloud can't play while downloading), then plays it. Afterwards it goes back to iCloud only and the disk gets its space back, unless **Giữ trên máy này** is ticked. The ⋯ menu also has **Tải về và giữ trên máy này** and **Giải phóng trên máy này**.
- **Bring videos already in iCloud Drive into the Kho.** **Đưa video từ iCloud Drive vào Kho…** on the iCloud card picks a folder in iCloud Drive.
  - Each video is downloaded, encrypted into the Kho on iCloud with its subfolders, and freed from this PC.
  - The originals are deleted in iCloud once the encrypted copy is up. This can be turned off. Apple keeps deleted files for 30 days in Recently Deleted on iCloud.com.
  - The originals never go through the Windows Recycle Bin, which would keep an unencrypted copy on the PC.
  - Each video needs about twice its size free on the iCloud Drive disk while it passes through. Videos too large for the space left are kept out, with a note. When the disk fills up, the work waits for iCloud to upload (about 3 MB/s) and then goes on.
- **Files only on iCloud are never downloaded by themselves.** The Library, the player, hover previews, **Quét lại Kho** and **Lấy ra** skip such files or ask first, instead of pulling multi-GB files down. A Kho can't be created inside iCloud Drive itself, and the lock can't be turned off while videos are on iCloud.

## What's new in 1.11.1

1.11.0 was never published (its build stopped at a test), so 1.11.1 brings its changes.

- **One-time codes for the Kho (Google Authenticator).** In **Cài đặt → Kho riêng → Bảo mật mở khoá**, turn on **Mã một lần**: scan the QR code with Google Authenticator (or any authenticator app), type a code to confirm, done. After the right PIN, the Kho asks for the 6-digit code from the phone. By default it asks the first time after the app starts, then again 12 hours after the last code; it can also ask every time or once a day. Opening the Kho from the iPhone always asks.
- **The code is asked again for sensitive changes**: turning the lock off, changing the PIN, making a new recovery code, taking videos out of the Kho, turning the codes off and clearing the unlock log. Taking videos out now asks for the PIN (and the code), which it did not before.
- **Longer PINs or a password.** New locks use a **6-digit PIN** by default; 4 or 8 digits and a password (8 characters or more) can be chosen. The PIN is checked with a key that is 4 times slower to guess. A Kho locked with a 4-digit PIN still opens as before and suggests a longer one.
- **No phone at hand?** The recovery code opens the Kho without the 6-digit code, and moving the codes to a new phone works from there. When the PC clock is off and every code looks wrong, the lock screen says so and opens the Windows time settings.
- **Unlock log** (**Xem…**): when the Kho was opened, locked and changed, from the PC or the iPhone, with wrong tries grouped. No video names. After wrong tries, the next unlock shows **Có người thử mở Kho từ lần mở trước**. Wrong tries from the iPhone also show a Windows notification.
- **Panic key** **Ctrl+Alt+L** (can be changed): locks the Kho at once, from any app, with no animation, and hides ViSUBLY to the tray. Hiding to the tray locks the Kho too (can be turned off).
- **iPhone**: the lock screen shows as many dots as the Kho's PIN has, a password field for a password, then the step for the 6-digit code.

## What's new in 1.10.0

- **Pause and resume downloads.** Each row has **Tạm dừng** and **Tiếp tục**. The parts already downloaded are kept, and resuming fetches only what is missing (HLS, MP4 and MEGA links). Links that can only be downloaded in one go (some DASH or live streams) say so before you pause: they restart from the beginning.
- **Tải ngay** on a waiting row starts it at once, even when the parallel limit is reached (up to 4 downloads at a time).
- **⋯ menu on each row**: move it to the top or bottom of the queue, open the source page, show the log, cancel or remove. Cancelling asks first when downloaded parts would be deleted.
- **Select several rows** (tick boxes, Shift for a range) to pause, resume, retry or remove them together. **Tạm dừng tất cả**, **Tiếp tục tất cả** and **Thử lại tất cả lỗi** sit above the list.
- **Downloads continue after a restart.** Rows that were downloading when the app closed carry on by themselves from where they were. Rows you paused stay paused.
- **Tries again by itself** after a network error, a server error or a busy server: after 30 s, then 2, 5, 10 and 30 min. When the network comes back or Windows wakes up, it tries again right away. Expired links (403/404) are not retried: the row says **Link hết hạn** and offers to open the source page.
- **Continue with a new link.** Grab the same video again in Chrome and the dialog offers **Tải tiếp dòng cũ bằng link mới**: the old row continues with the new link and keeps its quality, its parts and where it saves to.
- **Full drive.** Every download (not only those for the Kho) pauses when its drive has under 5 GB free, keeps its parts and continues by itself once the drive has more than 6 GB free. The download dialog warns when the queue would fill the drive.
- **Overview strip**: total speed, what is left to download, when everything should be done, free space on the drive, and **Khi xong tất cả**. Each row shows the size downloaded ("1.2 GB / 3.4 GB") and the page's picture as a thumbnail (never for Kho downloads).
- **Grouped notifications.** Downloads that finish together give one notification ("Đã tải xong 5 video · 1 lỗi"); clicking it opens Tải xuống. Kho downloads are never named.
- **Fix: a stopped download lost the parts it had finished.** The downloader recorded finished parts only when its whole run ended, so stopping halfway (or the Kho's "drive full" stop) threw them away. Each part is now recorded as soon as it is done.
- **Fixes from an independent QC pass**: removing selected rows no longer touches rows hidden by the filter; a finished download can no longer be cancelled by an old question left on its row; retrying a row ignores errors from its earlier runs.

## What's new in 1.9.2

1.9.1 was never published (its build failed), so 1.9.2 brings its changes, with FFmpeg updated to 8.1.4.

- **Fix: the download queue was lost at every start in 1.9.0.** A download with missing parts made the whole queue fail to load. The empty queue was then saved, and finished videos waiting to go into the Kho were deleted. Please update before opening the app again.
  - The queue is now read row by row. A row that can't be read is set aside, and the rest come back.
  - An unreadable queue file is kept, and the copy from the last good start is used.
  - A finished video in the Kho's waiting folder that has lost its row is no longer deleted. It comes back as **Video khôi phục …** and goes into the Kho.
- **Giữ máy chạy tới khi xong really keeps the PC awake.** Before, Windows could still go to sleep on its own when idle with downloads, Kho jobs or an upscale left. The display can still turn off, and Sleep chosen by you still works.
- **Kho work goes on when Windows sleeps.** The Kho locks like it does for Win+L: opening the app needs the PIN, but the encodes continue after the PC wakes up, without the PIN. If the graphics card fails just after the wake, the encode continues from where it was. Turn **Máy ngủ vẫn chạy tiếp việc của Kho** off in **Cài đặt → Kho riêng** to lock the Kho fully on sleep; the encode then waits for the PIN and continues from where it stopped, with a notification and **N việc chờ nhập PIN** on the tray icon.
- **Xoá hẳn file, không qua Thùng rác** in **Cài đặt → Tải xuống** or **Kho riêng** now covers the whole app: **Xoá video** on a download with missing parts, the older copy replaced by a re-download, and originals moved into the Kho. The Kho transfer dialog can change it for one transfer.
- **SUB tag in the Kho**, next to HEVC/AV1/H.264.
  - It turns on by itself when a video comes with subtitle files or has subtitles inside.
  - You can set it yourself for videos with subtitles in the picture: **+ SUB** in the transfer dialog, the subtitles dialog, or **Gắn thẻ Sub** on the selection bar.
  - The **Có phụ đề** filter uses it.
- **Dialogs no longer flash or jump to the top** when you tick a box, for example in the MEGA and the move dialogs.
- **Fixes from a full QA pass**
  - **Khởi động lại ngay** restarts the app properly. Before, the app could keep running half stopped, without the Kho or the Chrome connection.
  - The PC key of the Kho, the settings, **Xem tiếp** and the iPhone/Chrome pairings are no longer overwritten when the file is busy or damaged at start. A damaged file is kept next to the new one. Before, the PIN could stop working, and only the recovery code opened the Kho.
  - **Xoá bản gốc** deletes only the subtitle files next to the video. A subtitle shared by two videos goes into the Kho with both. A subtitle picked from another folder is kept.
  - A download into the Kho whose drive was unplugged at start now waits for the drive instead of failing.
  - Opening another Kho no longer throws away the first Kho's queue and half-done encodes.
  - Clicking the SUB tag in the transfer dialog no longer unticks the video.
  - Shutting down or restarting Windows saves the download queue, the Kho queue and **Xem tiếp** first.

## What's new in 1.7.1

- **Subtitles in the Kho.** Subtitles stay separate tracks (nothing is burnt into the picture), up to 12 per video.
  - The import dialog shows each video's subtitles. Drop an SRT, VTT or ASS file on a video's row, or use **+ Phụ đề**. Subtitles whose names match no video wait under **Phụ đề chưa gắn** so you can pick the video, instead of being left out.
  - Dropping more videos on the open import dialog adds them to the list instead of starting over.
  - For videos already in the Kho: **Thêm phụ đề…** in the ⋯ menu, or **Phụ đề…** in the player, adds, reorders (**Đặt mặc định**) and removes subtitles. Dropping a subtitle file on a video card also adds it.
  - ASS/SSA subtitles are converted to SRT (the text is kept, the styling is not).
  - The player turns on the first subtitle. With two or more, pick one in **Thông tin** or **Lời thoại**.
- **Drag a picture in as the cover.** **Đổi ảnh bìa** and a folder's own picture take images dragged from Explorer, Google Images or any web page.
  - Web pictures are downloaded in memory and stored only in the Kho (encrypted when it has a PIN). No copy is left in the download folder.
  - Dropping a picture on a video card opens **Đổi ảnh bìa** with it selected.
  - When a site refuses the download, the app says so and suggests **Sao chép hình ảnh** → **Dán ảnh**.
- **Fixes**
  - Menus, the selection bar and open lists in the Kho no longer flicker while videos move between drives. The hover preview and the progress spinners keep running too.

## What's new in 1.7.0

- **Kho riêng on several drives.** Add a Kho on another internal drive in **Cài đặt → Kho riêng → Kho trên từng ổ**. In the app it is still one Kho with one PIN.
  - New videos go to the Kho on the same drive as the file, or always to the main Kho (**Video mới vào Kho ở ổ nào**). The import dialog shows the drive for each folder and warns when a drive is short of space.
  - Downloads straight into the Kho pick a drive on their own (the drive of the copy being replaced, then the drive that holds the folder, then the main Kho). Use **Đổi ổ** in the download dialog to change it.
  - **Chuyển sang ổ khác** moves videos, a folder or a whole drive. Each video is copied, checked, then removed from the old drive. **Gộp vào ổ khác rồi gỡ** empties a drive and removes it.
  - When a drive is unplugged, its videos stay listed, dimmed, and play again as soon as it is back. You can filter by drive or hide them.
  - **Báo khi ổ sắp hỏng**: the app asks Windows how each drive is doing at start and every 6 hours. A failing drive gets a banner with a one-click move.
  - A new Kho can't be created on a USB stick, memory card, network drive or FAT32 drive.
- **Kiểm tra Kho** in **Cài đặt → An toàn dữ liệu** reads every video back and compares it with its checksum. It runs in the background and pauses while you watch.
  - It finds damaged parts (with their time in the video), missing files and leftover files.
  - Each problem offers **Thay bằng bản gốc**, **Giữ như hiện tại** or **Xoá khỏi Kho**. **Dọn** removes the leftovers and frees their space, and **Lưu báo cáo** saves a text report.
- **Downloads pick up where they stopped.** Parallel HLS and MP4 downloads keep the pieces they already have, so quitting the app midway no longer starts the download over.
  - Downloading into the Kho: if the drive drops under 5 GB free, the download pauses. **Chuyển phần đã tải sang ổ F: rồi tải tiếp** moves what was downloaded and fetches only the rest.
  - If the drive disappears, the download waits and carries on by itself when the drive is back.
- **A faster Kho queue.**
  - Encoding, copying (one lane per drive) and background work run side by side. The next video is analysed while the current one encodes.
  - The quality search stops as soon as the answer is clear and starts from what this PC has learned.
  - The queue survives a restart (encrypted when the Kho has a PIN): **Đã nhớ hàng đợi từ lần trước**.
- **ViSUBLY Grabber 1.3.1**: picks up the qualities of MP4 videos from the page's player, follows redirected links and sets ad streams aside. Reload the extension in `chrome://extensions` after updating.
- **Fixes**
  - Cancelling a download now removes its temporary folder.
  - A quick import into the Kho that was interrupted at the wrong moment could lose the original file. The file now goes back to where it was.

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

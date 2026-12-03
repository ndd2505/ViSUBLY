// All page copy, Vietnamese (default, served at /) and English (served at /en/).
// Strings with markup (<b>, <code>, <a>) are trusted site copy rendered as HTML.
// The app replicas (scenes) stay in Vietnamese in both languages, like the real app.
export type Lang = 'vi' | 'en';

const vi = {
  meta: {
    title: 'ViSUBLY · Tải video từ Chrome, xem kèm phụ đề',
    description: 'ViSUBLY bắt luồng video HLS, DASH, MP4 khi bạn xem trên Chrome, tải nhanh bằng nhiều kết nối, phát kèm phụ đề, nâng nét bằng GPU và cất vào Kho riêng có khoá. Miễn phí cho Windows.',
    features: ['Bắt luồng HLS, DASH, MP4 từ Chrome', 'Tải song song nhiều kết nối', 'Trình phát kèm phụ đề .srt và .vtt', 'Nâng nét bằng RTX Video Super Resolution', 'Kho riêng: nén HEVC/AV1 và khoá bằng mã PIN', 'Xem trên iPhone qua Wi‑Fi'],
    privacyTitle: 'Chính sách quyền riêng tư · ViSUBLY',
    privacyDesc: 'ViSUBLY lưu gì trên máy bạn, extension Chrome đọc gì, và cách chúng tôi xử lý dữ liệu Google trong tương lai.',
    termsTitle: 'Điều khoản sử dụng · ViSUBLY',
    termsDesc: 'Điều khoản sử dụng app Visubly Studio, extension ViSUBLY Grabber và trang web này.',
    locale: 'vi_VN',
  },
  nav: { label: 'Chính', features: 'Tính năng', install: 'Cài đặt', faq: 'Hỏi đáp', download: 'Tải về', lang: 'Ngôn ngữ', theme: 'Đổi giao diện sáng/tối', home: 'Trang chủ' },
  hero: {
    h1a: 'Video trên web, về máy bạn.',
    h1b: 'Kèm phụ đề.',
    lead: 'ViSUBLY tìm luồng video khi bạn lướt Chrome, tải về bằng nhiều kết nối cùng lúc, phát kèm phụ đề, làm nét bằng GPU và cất riêng vào Kho có khoá. Miễn phí cho Windows.',
    dlWin: 'Tải cho Windows',
    dlMeta: 'v{v} · Bộ cài · {size}',
    portable: 'Bản portable',
    osNote: 'ViSUBLY chạy trên Windows. Gửi link tải sang máy tính của bạn:',
    copyLink: 'Sao chép link',
    fine: 'Windows 10/11 64-bit · Cần Chrome để bắt link · Bộ cài chưa ký số',
    proof: ['HLS · DASH · MP4', 'Tải nhanh tới 7×', 'RTX Video Super Resolution', 'Kho riêng khoá bằng PIN', 'Xem trên iPhone qua Wi‑Fi'],
  },
  chapters: { hero: 'Mở đầu', grab: 'Bắt link', download: 'Tải nhanh', watch: 'Xem', sharpen: 'Nâng nét', iphone: 'iPhone', vault: 'Kho riêng', more: 'Tiện ích', soon: 'Sắp có', install: 'Cài đặt', faq: 'Hỏi đáp' },
  grab: {
    h2: 'Đang xem video trên Chrome? Một chạm là gửi sang app.',
    p: 'Extension ViSUBLY Grabber nhận ra luồng HLS, DASH và MP4 ngay khi video phát, kể cả playlist bị giấu. Chọn chất lượng trong popup, app mở hộp thoại “Tải video này?” với đúng chất lượng đó.',
    ticks: [
      'Nút “Tải bằng ViSUBLY” hiện ngay trên video đang xem.',
      'Mỗi video một thẻ, kèm dung lượng ước tính; video ngắn và quảng cáo được gom riêng.',
      'Chỉ gửi sang app trên chính máy bạn (127.0.0.1), ghép nối bằng mã 6 số.',
    ],
    replica: 'Hình bên cạnh dựng lại từ giao diện thật của app (app dùng tiếng Việt).',
    beam: '127.0.0.1 · đã ghép nối',
  },
  download: {
    h2: 'Nhiều kết nối cùng lúc, ra một file MP4.',
    p: 'Như IDM: các đoạn HLS (TS, fMP4, AES-128) tải song song rồi ghép trên máy, file MP4 lớn được chia nhiều phần. Gặp trang giới hạn kết nối, ViSUBLY tự lùi lại.',
    stats: [['5×', 'HLS AES-128'], ['7×', 'MP4 148 MB'], ['3', 'lượt tải cùng lúc']],
    statNote: 'So với bản 1.2.1, trên máy chủ thử giới hạn 2 MB/s mỗi kết nối.',
    ticks: ['Dán link hoặc cả lệnh cURL cũng tải được.', 'Lỗi có lý do và cách sửa dễ hiểu; tải xong có thông báo Windows.'],
    lanesH: '8 kết nối song song cho video này',
    lanesS: 'Các đoạn tải cùng lúc rồi ghép thành MP4 trên máy.',
  },
  watch: {
    h2: 'Trình phát làm ra để xem phụ đề.',
    p: 'File .srt hoặc .vtt cùng tên tự nạp, tự nhận UTF-8, UTF-16 và Windows-1258. Cả thư mục thành playlist và tự sang tập sau. Chế độ rạp và toàn màn hình giữ nguyên khung hình, thanh điều khiển tự ẩn sau 2,5 giây.',
    srt: 'Sóng vẫn vỗ vào ghềnh đá suốt đêm.',
    keys: [['Space', 'Phát / dừng'], ['← →', 'Tua 5 giây'], ['F', 'Toàn màn hình'], ['T', 'Chế độ rạp'], ['Shift N', 'Tập sau']],
    cues: ['Sóng vẫn vỗ vào ghềnh đá suốt đêm.', 'Mai mình đi tiếp về phía nam nhé.', 'Nhìn kìa, mặt trời sắp lặn rồi.'],
  },
  sharpen: {
    h2: '480p mờ thành 1080p nét, ngay khi đang phát.',
    p: 'Trên card NVIDIA RTX, ViSUBLY bật RTX Video Super Resolution mỗi khi video được phóng to, và nhãn trong trình phát cho biết lúc nào nó đang thật sự làm việc. Không xử lý trước, không tạo file mới. Cần bản nét để giữ lại? Tab Nâng cấp video xuất file 720p đến 4K bằng GPU.',
    levelsLabel: 'Danh sách mức nâng cấp và độ phù hợp với máy',
    thermal: 'Tự tạm dừng khi GPU vượt 85 °C, chạy lại khi xuống dưới 75 °C.',
    cmpL: '480p gốc', cmpR: 'Nâng nét RTX · 1080p', cmpHint: 'Kéo để so sánh · minh hoạ, độ vỡ hình được phóng đại', cmpAria: 'Kéo để so sánh',
  },
  iphone: {
    h2: 'Xem tiếp trên iPhone, qua Wi‑Fi nhà bạn.',
    steps: [
      'Mở trang Remote trên iPhone, bấm <b>Kết nối</b> (hoặc quét mã QR trong <b>Cài đặt → Remote iPhone</b>).',
      'Bấm <b>Cho phép</b> trên PC. Chỉ cần một lần.',
      'Chọn video trong thư viện và xem. Lần sau điện thoại tự kết nối.',
    ],
    p: 'Chỉ chạy trong mạng nhà bạn. Mỗi điện thoại có mã riêng và gỡ được bất cứ lúc nào.',
    replica: 'Hình bên cạnh dựng lại từ giao diện thật của app và trang Remote.',
    arc: 'Wi‑Fi · chỉ trong mạng nhà bạn',
  },
  vault: {
    h2: 'Kho riêng: nhỏ hơn, có khoá.',
    p: 'Kéo video vào Kho: ViSUBLY nén lại sang HEVC hoặc AV1 mà hình gần như không đổi, rồi khoá bằng mã PIN 4 số nếu bạn muốn. Xem ngay trong app hoặc trên iPhone.',
    stats: [['30–40 %', 'nhỏ hơn · HEVC'], ['45–55 %', 'nhỏ hơn · AV1'], ['AES‑256', 'khi bật khoá']],
    statNote: 'Ước tính với video web H.264 1080p ở VMAF 95. Bớt được dưới 10 % thì ViSUBLY giữ bản gốc.',
    ticks: [
      'Bật “Lưu thẳng vào Kho riêng” khi tải: không để lại file trong thư mục tải hay dòng lịch sử.',
      'Mã PIN đi kèm khoá của máy do Windows bảo vệ; mã khôi phục mở Kho trên máy khác.',
      'Tự khoá khi không dùng, khi máy ngủ hoặc khoá màn hình.',
    ],
    replica: 'Hình bên cạnh dựng lại từ giao diện thật của app.',
    note: 'HEVC · nhỏ hơn 38 % · đã mã hoá',
  },
  more: {
    h2: 'Những thứ nhỏ làm app dễ dùng.',
    items: [
      ['drop', 'Kéo thả', 'Thả thư mục vào cửa sổ để thành Thư viện, thả video để phát, thả .srt để nạp phụ đề.'],
      ['open', 'Mở bằng ViSUBLY', 'Đặt làm app mặc định cho .mp4 .m4v .mkv .webm .mov. Nhấp đúp là phát, cả thư mục thành playlist.'],
      ['theme', 'Tối và sáng', 'Chọn Tối, Sáng hoặc Theo Windows. Giao diện tối là mặc định.'],
      ['shield', 'Tự bảo vệ', 'GPU chạy hết sức làm video giật thì nâng nét tự tạm nghỉ; GPU gặp sự cố thì tự tắt và cho bạn biết lý do.'],
    ],
  },
  soon: {
    h2: 'Phụ đề AI tiếng Việt, ngay trong app.',
    p: 'Nghe tiếng bằng Whisper, dịch và soát bằng Claude hoặc ChatGPT, rồi sửa từng dòng trước khi lưu. Trong lúc chờ, bạn vẫn nạp được file .srt và .vtt của mình.',
    items: ['Tạm dừng và tiếp tục tải', 'Bản macOS và app iPhone', 'Extension trên Chrome Web Store', 'Ký số và tự cập nhật'],
    cue: '[Phụ đề AI] Đang nghe…',
  },
  install: {
    h2: 'Tải ViSUBLY cho Windows',
    steps: [
      'Chạy bộ cài. Nếu Windows báo <b>Windows protected your PC</b>, chọn <b>More info → Run anyway</b>.',
      'Trong ViSUBLY mở <b>Cài đặt → Kết nối Chrome → Mở thư mục extension</b>. Ở <code>chrome://extensions</code>, bật Developer mode rồi chọn <b>Load unpacked</b>.',
      'Bấm biểu tượng ViSUBLY trên Chrome và nhập mã 6 số hiện trong app.',
    ],
    req: 'Windows 10/11 64-bit · Chrome 111 trở lên · Nâng nét cần NVIDIA RTX 20 trở lên hoặc Intel Arc / Iris Xe',
    released: 'Phát hành {date}',
    latest: 'Bản mới nhất',
    setup: 'Bộ cài (khuyên dùng)',
    portable: 'Bản portable, không cần cài',
    sha: 'SHA256 của bộ cài',
    copy: 'Sao chép', copied: 'Đã chép', copyFail: 'Chọn và chép thủ công',
    repo: 'Mã nguồn', releases: 'Các bản phát hành', issues: 'Báo lỗi',
  },
  faq: {
    h2: 'Câu hỏi thường gặp',
    items: [
      ['ViSUBLY có miễn phí không?', 'Có. ViSUBLY là dự án cá nhân, không quảng cáo và không cần tài khoản.'],
      ['Có tải được Netflix hay nội dung có DRM không?', 'Không, và sẽ không hỗ trợ. ViSUBLY chỉ tải luồng không có DRM. Hãy chỉ tải nội dung bạn sở hữu hoặc được phép lưu.'],
      ['Máy nào dùng được nâng nét RTX?', 'Card NVIDIA GeForce RTX 20 trở lên, driver 531.18 trở lên, và bật RTX Video Enhancement → Super Resolution trong NVIDIA App. Intel Arc / Iris Xe đang thử nghiệm. Máy khác vẫn phát video ở chất lượng gốc.'],
      ['Vì sao Windows cảnh báo khi cài?', 'Bộ cài chưa được ký số nên SmartScreen chưa nhận ra. Chọn More info → Run anyway. Bạn có thể đối chiếu mã SHA256 ở trên với file SHA256SUMS.txt trên GitHub.'],
      ['Dữ liệu của tôi có bị gửi đi đâu không?', 'Không. App không có tài khoản hay thống kê sử dụng, và extension chỉ gửi link sang app trên chính máy bạn. Chi tiết trong <a href="/privacy/">Chính sách quyền riêng tư</a>.'],
      ['Kho riêng khác gì một thư mục bình thường?', 'Video trong Kho được nén lại cho nhỏ hơn (HEVC hoặc AV1) và phát được ngay trong app hay trên iPhone qua trang Remote. Khi bật khoá, video, ảnh thu nhỏ, phụ đề và cả tên video đều được mã hoá AES-256, chỉ ViSUBLY mở được sau khi bạn nhập mã PIN.'],
      ['Quên mã PIN Kho riêng thì sao?', 'Dùng mã khôi phục (hiện ra khi bạn bật khoá) để mở Kho và đặt mã PIN mới. Mã này cũng mở được Kho trên máy khác hoặc sau khi cài lại Windows. Chúng tôi không giữ bản sao nào, nên nếu mất cả mã PIN lẫn mã khôi phục thì không ai mở lại được video đã khoá.'],
      ['Nén lại có làm video xấu đi không?', 'Trước khi nén, ViSUBLY thử vài đoạn ngắn và đo bằng VMAF, rồi chọn mức nhỏ nhất mà mắt thường không thấy khác. Nếu không giữ được chất lượng đó hoặc chỉ bớt dưới 10 %, video được giữ nguyên. Bản gốc chỉ bị xoá khi bạn chọn, và chỉ sau khi bản trong Kho đã được kiểm tra.'],
      ['Có bản cho Mac không?', 'Chưa. Bản macOS và app iPhone nằm trong kế hoạch. Hiện bạn đã xem được trên iPhone qua trang Remote.'],
    ],
  },
  footer: {
    resp: 'Dùng có trách nhiệm: chỉ tải nội dung bạn sở hữu hoặc được phép lưu, và tôn trọng điều khoản của từng trang web.',
    aff: 'ViSUBLY không liên kết với NVIDIA, Intel, Google hay Microsoft.',
    contact: 'Liên hệ:',
    copy: '© 2026 ViSUBLY · một sản phẩm trên duytheegg.xyz',
    privacy: 'Quyền riêng tư', terms: 'Điều khoản', links: 'Liên kết',
  },
  player: { label: 'Thanh chương', pause: 'Tạm dừng chuyển động', resume: 'Bật lại chuyển động' },
  legal: { privacy: 'Quyền riêng tư', terms: 'Điều khoản', toc: 'Mục lục', back: '← Về trang chủ', docs: 'Tài liệu' },
  notFound: { title: 'Không tìm thấy trang', p: 'Trang này không tồn tại hoặc đã được chuyển đi.', home: 'Về trang chủ' },
};

const en: typeof vi = {
  meta: {
    title: 'ViSUBLY · Grab videos from Chrome, watch with subtitles',
    description: 'ViSUBLY grabs HLS, DASH and MP4 streams while you watch in Chrome, downloads them over several connections, plays them with subtitles, sharpens them on your GPU and keeps them in a locked Vault. Free for Windows.',
    features: ['Grabs HLS, DASH and MP4 streams from Chrome', 'Parallel multi-connection downloads', 'Player with .srt and .vtt subtitles', 'Sharpening with RTX Video Super Resolution', 'Vault: HEVC/AV1 re-encoding and PIN lock', 'Watch on iPhone over Wi‑Fi'],
    privacyTitle: 'Privacy Policy · ViSUBLY',
    privacyDesc: 'What ViSUBLY stores on your PC, what the Chrome extension reads, and how future Google sign-in data would be handled.',
    termsTitle: 'Terms of Service · ViSUBLY',
    termsDesc: 'Terms for the Visubly Studio app, the ViSUBLY Grabber extension and this website.',
    locale: 'en_US',
  },
  nav: { label: 'Main', features: 'Features', install: 'Install', faq: 'FAQ', download: 'Download', lang: 'Language', theme: 'Switch light/dark theme', home: 'Home' },
  hero: {
    h1a: 'Web videos, saved to your PC.',
    h1b: 'With subtitles.',
    lead: 'ViSUBLY finds video streams while you browse in Chrome, downloads them over several connections at once, plays them with subtitles, sharpens them on your GPU and keeps the private ones in a locked Vault. Free for Windows.',
    dlWin: 'Download for Windows',
    dlMeta: 'v{v} · Installer · {size}',
    portable: 'Portable',
    osNote: 'ViSUBLY runs on Windows. Send the download link to your PC:',
    copyLink: 'Copy link',
    fine: 'Windows 10/11 64-bit · Chrome needed to grab links · Installer not code-signed yet',
    proof: ['HLS · DASH · MP4', 'Up to 7× faster downloads', 'RTX Video Super Resolution', 'PIN-locked Vault', 'Watch on iPhone over Wi‑Fi'],
  },
  chapters: { hero: 'Intro', grab: 'Grab', download: 'Download', watch: 'Watch', sharpen: 'Sharpen', iphone: 'iPhone', vault: 'Vault', more: 'Extras', soon: 'Soon', install: 'Install', faq: 'FAQ' },
  grab: {
    h2: 'Watching a video in Chrome? One click sends it to the app.',
    p: 'The ViSUBLY Grabber extension spots HLS, DASH and MP4 streams as soon as a video plays, even hidden playlists. Pick a quality in the popup and the app opens its “Download this video?” dialog with that quality selected.',
    ticks: [
      'A “Download with ViSUBLY” button appears right on the video you are watching.',
      'One card per video with estimated sizes; short clips and ads are grouped separately.',
      'Sends only to the app on your own PC (127.0.0.1), paired with a 6-digit code.',
    ],
    replica: 'The picture is rebuilt from the real app screens (the app UI is in Vietnamese).',
    beam: '127.0.0.1 · paired',
  },
  download: {
    h2: 'Many connections at once, one MP4 file.',
    p: 'Like IDM: HLS segments (TS, fMP4, AES-128) download in parallel and are joined on your PC, and large MP4 files are split into ranges. When a site limits connections, ViSUBLY backs off on its own.',
    stats: [['5×', 'HLS AES-128'], ['7×', 'MP4 148 MB'], ['3', 'downloads at once']],
    statNote: 'Compared with 1.2.1, on a test server capped at 2 MB/s per connection.',
    ticks: ['Paste a link, or even a whole cURL command.', 'Errors come with a plain reason and a fix; a Windows notification tells you when it is done.'],
    lanesH: '8 parallel connections for this video',
    lanesS: 'Segments download at once, then join into an MP4 on your PC.',
  },
  watch: {
    h2: 'A player made for subtitles.',
    p: 'Matching .srt or .vtt files load on their own, in UTF-8, UTF-16 or Windows-1258. The folder becomes a playlist that moves to the next episode. Theater and fullscreen never crop the picture, and the controls hide after 2.5 seconds.',
    srt: 'The waves kept hitting the rocks all night.',
    keys: [['Space', 'Play / pause'], ['← →', 'Seek 5 s'], ['F', 'Fullscreen'], ['T', 'Theater'], ['Shift N', 'Next episode']],
    cues: ['The waves kept hitting the rocks all night.', 'Tomorrow we keep heading south.', 'Look, the sun is about to set.'],
  },
  sharpen: {
    h2: 'Blurry 480p turns into sharp 1080p, while it plays.',
    p: 'On NVIDIA RTX cards, ViSUBLY turns on RTX Video Super Resolution whenever the video is shown larger than its size, and a label in the player shows when it is actually working. Nothing is processed in advance and no file is created. Want a sharp copy to keep? The Upscale tab renders a 720p to 4K file on your GPU.',
    levelsLabel: 'Upscale levels and how well each fits this PC',
    thermal: 'Pauses itself when the GPU passes 85 °C and resumes below 75 °C.',
    cmpL: 'Original 480p', cmpR: 'RTX sharpened · 1080p', cmpHint: 'Drag to compare · illustration, blockiness exaggerated', cmpAria: 'Drag to compare',
  },
  iphone: {
    h2: 'Keep watching on your iPhone, over your home Wi‑Fi.',
    steps: [
      'Open the Remote page on the iPhone and tap <b>Kết nối</b> (Connect), or scan the QR code in <b>Settings → Remote iPhone</b>.',
      'Click <b>Cho phép</b> (Allow) on the PC. Only once.',
      'Pick a video from the library and watch. Next time the phone reconnects on its own.',
    ],
    p: 'Works on your home network only. Each phone gets its own key, and you can remove it any time.',
    replica: 'The picture is rebuilt from the real app and Remote page.',
    arc: 'Wi‑Fi · your home network only',
  },
  vault: {
    h2: 'The Vault: smaller, and locked.',
    p: 'Drag videos into the Vault: ViSUBLY re-encodes them to HEVC or AV1 with the picture practically unchanged, then locks them with a 4-digit PIN if you like. Watch them in the app or on your iPhone.',
    stats: [['30–40 %', 'smaller · HEVC'], ['45–55 %', 'smaller · AV1'], ['AES‑256', 'when locked']],
    statNote: 'Estimated for 1080p H.264 web video at VMAF 95. Under 10 % saved? The original is kept.',
    ticks: [
      'Turn on “Lưu thẳng vào Kho riêng” (Save to the Vault) when downloading: no file in your download folder, no history entry.',
      'The PIN works with a key Windows protects on this PC; a recovery code opens the Vault on another PC.',
      'Locks itself when idle, when the PC sleeps or when you lock Windows.',
    ],
    replica: 'The picture is rebuilt from the real app screens (the app UI is in Vietnamese).',
    note: 'HEVC · 38 % smaller · encrypted',
  },
  more: {
    h2: 'Small things that make it easy.',
    items: [
      ['drop', 'Drag and drop', 'Drop a folder to browse it in the Library, a video to play it, or an .srt file to load it.'],
      ['open', 'Open with ViSUBLY', 'Make it the default app for .mp4 .m4v .mkv .webm .mov. Double-click to play, with the folder as a playlist.'],
      ['theme', 'Dark and light', 'Choose Dark, Light or follow Windows. Dark is the default.'],
      ['shield', 'Fails safe', 'If the GPU is maxed out and playback stutters, sharpening pauses itself; if the GPU crashes, it turns off and tells you why.'],
    ],
  },
  soon: {
    h2: 'AI Vietnamese subtitles, inside the app.',
    p: 'Transcribe with Whisper, translate and review with Claude or ChatGPT, then fix any line before saving. Until then, you can load your own .srt and .vtt files.',
    items: ['Pause and resume downloads', 'macOS build and an iPhone app', 'Extension on the Chrome Web Store', 'Code signing and auto-update'],
    cue: '[AI subtitles] Listening…',
  },
  install: {
    h2: 'Get ViSUBLY for Windows',
    steps: [
      'Run the installer. If Windows says <b>Windows protected your PC</b>, choose <b>More info → Run anyway</b>.',
      'In ViSUBLY open <b>Settings → Connect Chrome → Open extension folder</b>. In <code>chrome://extensions</code>, turn on Developer mode and choose <b>Load unpacked</b>.',
      'Click the ViSUBLY icon in Chrome and enter the 6-digit code shown in the app.',
    ],
    req: 'Windows 10/11 64-bit · Chrome 111 or later · Sharpening needs NVIDIA RTX 20 or newer, or Intel Arc / Iris Xe',
    released: 'Released {date}',
    latest: 'Latest release',
    setup: 'Installer (recommended)',
    portable: 'Portable, no install',
    sha: 'Installer SHA256',
    copy: 'Copy', copied: 'Copied', copyFail: 'Select and copy it',
    repo: 'Source code', releases: 'Releases', issues: 'Report a bug',
  },
  faq: {
    h2: 'Questions',
    items: [
      ['Is ViSUBLY free?', 'Yes. It is a personal project with no ads and no account.'],
      ['Can it download Netflix or other DRM content?', 'No, and it never will. ViSUBLY only saves streams without DRM. Only download content you own or have permission to save.'],
      ['Which PCs can use RTX sharpening?', 'NVIDIA GeForce RTX 20 or newer with driver 531.18 or later, with RTX Video Enhancement → Super Resolution turned on in the NVIDIA App. Intel Arc / Iris Xe is experimental. Other PCs play the original quality.'],
      ['Why does Windows warn me when installing?', 'The installer is not code-signed yet, so SmartScreen does not recognise it. Choose More info → Run anyway. You can compare the SHA256 above with SHA256SUMS.txt on GitHub.'],
      ['Does my data leave my PC?', 'No. The app has no account and no usage tracking, and the extension sends links only to the app on your own PC. Details are in the <a href="/en/privacy/">Privacy Policy</a>.'],
      ['How is the Vault different from a normal folder?', 'Videos in the Vault are re-encoded to be smaller (HEVC or AV1) and play right away in the app or on your iPhone through the Remote page. When the lock is on, the videos, thumbnails, subtitles and even the titles are encrypted with AES-256, and only ViSUBLY can open them after you enter your PIN.'],
      ['What if I forget my Vault PIN?', 'Use the recovery code (shown when you turn the lock on) to open the Vault and set a new PIN. It also opens the Vault on another PC or after reinstalling Windows. We keep no copy, so if you lose both the PIN and the recovery code, nobody can open the locked videos again.'],
      ['Does re-encoding make videos look worse?', 'Before encoding, ViSUBLY tries a few short clips and measures them with VMAF, then picks the smallest setting that looks the same to the eye. If it cannot keep that quality, or would save less than 10 %, the video is kept as it is. The original is deleted only if you ask, and only after the copy in the Vault has been verified.'],
      ['Is there a Mac version?', 'Not yet. A macOS build and an iPhone app are planned. You can already watch on iPhone through the Remote page.'],
    ],
  },
  footer: {
    resp: 'Use it responsibly: only download content you own or may save, and respect each website’s terms.',
    aff: 'ViSUBLY is not affiliated with NVIDIA, Intel, Google or Microsoft.',
    contact: 'Contact:',
    copy: '© 2026 ViSUBLY · part of duytheegg.xyz',
    privacy: 'Privacy', terms: 'Terms', links: 'Links',
  },
  player: { label: 'Chapters', pause: 'Pause motion', resume: 'Resume motion' },
  legal: { privacy: 'Privacy', terms: 'Terms', toc: 'Contents', back: '← Back to home', docs: 'Documents' },
  notFound: { title: 'Page not found', p: 'This page does not exist or has moved.', home: 'Back to home' },
};

export const DICT = { vi, en };
export type Dict = typeof vi;

/** Path prefix for a language: '' for Vietnamese (default), '/en' for English. */
export const prefix = (lang: Lang) => (lang === 'en' ? '/en' : '');

export function fill(s: string, values: Record<string, string>) {
  return s.replace(/\{(\w+)\}/g, (_, k) => values[k] ?? '');
}

# Báo cáo nghiên cứu (08/12/2026): Kho nhiều ổ đĩa + ViSUBLY trên TV (ViTVOS)

Chỉ là nghiên cứu, chưa sửa code. ViSUBLY 1.6.2 đã phát hành trước đó (GitHub Release v1.6.2).

## Phần 1 — Mỗi ổ đĩa một Kho, giao diện gộp làm một

**Kết luận: làm được, không phải đổi định dạng Kho trên đĩa.** Mỗi ổ có một thư mục Kho bình thường như hiện nay. Kho hiện tại `E:\World_of_Tanks_ASIA\ViSUBLY Vault` thành "Kho ổ E", không phải chuyển gì.

Ổ trên máy: C còn 35/118 GB · D (DATA) còn 10/466 GB · E còn 56/466 GB.

### Lợi ích thật
- Video ở ổ D vào Kho ổ D = đổi tên, tức thì, không tốn thêm chỗ (khi định dạng "Giữ nguyên" và Kho không khoá). Hiện nay D → Kho E phải chép toàn bộ và cần chỗ trống trên E.
- Có khoá hoặc nén HEVC/AV1: vẫn phải ghi file mới, nhưng ghi ngay trên ổ đó, không chép qua ổ khác.
- Dung lượng Kho = tổng các ổ.
- Lưu ý: ổ D chỉ còn 10 GB. Mặc định "cùng ổ" sẽ hết chỗ khi mã hoá/nén video lớn (cần chỗ cho bản mới trước khi xoá gốc) → app phải kiểm chỗ trống và gợi ý ổ khác.

### Phần làm được với code hiện có
1. Danh sách gộp: mã video ngẫu nhiên 32 ký tự nên không trùng giữa các ổ; thư mục cùng tên ở 2 ổ gộp làm một.
2. Phát, ảnh bìa, xem tiếp, đổi tên, xoá, lấy ra: như cũ; app tự biết video ở Kho nào.
3. Nhập: mặc định Kho cùng ổ với file nguồn (app đã có hàm so ổ `sameVolume`, đang dùng để chọn đổi tên hay chép); đổi được sang Kho ổ khác.
4. Tải thẳng vào Kho: Kho cùng ổ với thư mục tải về (tải về `E:\` → Kho E, chỉ đổi tên).
5. Tiến trình: 2 việc ở 2 ổ khác nhau chạy song song ít giành ổ cứng hơn.
6. Remote iPhone: tự thấy danh sách gộp.
7. Mới: "Chuyển video sang ổ khác" (chép → kiểm SHA-256 → mới xoá bản cũ, như cách nhập hiện nay).

### Cần bổ sung / cần quyết định
- **A. Khoá PIN (quan trọng nhất).** Hiện mỗi Kho có khoá chủ riêng; PIN và mã khôi phục được gắn với mã của Kho đó (AAD theo `header.id`; metaKey = derive(mk, vault id)). Đề xuất: các Kho dùng chung khoá chủ, Kho E làm gốc ("bộ Kho"): 1 PIN mở tất cả; mã khôi phục hiện có dùng cho mọi Kho; chuyển video đã mã hoá giữa ổ chỉ cần chép file (meta niêm phong lại bằng metaKey của Kho đích), không giải mã/mã hoá lại. Cách làm: Kho mới chép nguyên phần `lock` của Kho E và ghi `setId = id Kho E`; khi mở khoá dùng AAD theo `setId || id` → Kho E không phải sửa gì. Đổi PIN/thêm máy → ghi lại cho mọi Kho đang có mặt; Kho ở ổ đang rút được cập nhật khi cắm lại (số phiên bản khoá). Mỗi Kho một PIN thì phải nhập nhiều lần → không đề xuất.
- **B. Ổ vắng mặt** (ổ ngoài rút ra, ổ lỗi): video Kho đó hiện mờ "Ổ X không có mặt", không phát; cắm lại tự hiện; Kho khác không ảnh hưởng.
- **C. Ổ C:** chặn tạo Kho trên ổ cài Windows. Video từ ổ C (Desktop, Downloads) vào "Kho mặc định" (phải chép).
- **D. Chỗ trống:** kiểm chỗ trống của chính ổ đích; không đủ → gợi ý ổ khác.
- **E. Dò trùng video:** hiện chỉ dò trong 1 Kho → dò trên mọi Kho.
- **F. Cài đặt:** thay 1 thư mục Kho (`vaultDir`) bằng danh sách Kho theo ổ; tự chuyển cài đặt cũ; bật/tắt khoá chạy cho mọi Kho.
- **G. Bảng "Chuyển Kho sang ổ khác"** (đã có trong Cài đặt, `vault:listDrives`) đổi thành: chuyển Kho của một ổ, gộp Kho ổ này vào ổ kia, gỡ một Kho (chuyển hết video đi trước).
- **H. Khối lượng:** phần main giả định "1 Kho" ở ~40 chỗ (29 trong `vault-ipc.js`, 10 trong `vault-jobs.js`); đây là phần nặng nhất, cần thêm nhiều test.

### Giao diện cần cập nhật
1. Màn Kho riêng: giữ bố cục; nhãn ổ nhỏ ("D:") trên thẻ video (hoặc chỉ trong menu ⋯); thanh dung lượng đầu trang là tổng, bấm vào xem từng ổ.
2. Hộp thoại Chuyển vào Kho: dòng "Lưu vào: Kho ổ D · còn 10 GB ▾" + nhãn "Tức thì (cùng ổ)" / "Phải chép 12 GB"; nhiều file nhiều ổ → mỗi file về Kho ổ của nó, nút "Tất cả vào ổ…".
3. Cài đặt › Kho riêng: mục "Kho trên từng ổ": mỗi ổ (trừ C) một hàng: có Kho (đường dẫn, số video, dung lượng, Đổi thư mục, Gỡ) / chưa có (Tạo Kho ở ổ này); chọn Kho mặc định cho video từ ổ C.
4. Menu ⋯ video/thư mục: "Chuyển sang ổ khác…".
5. Tiến trình: thẻ việc ghi ổ đích ("→ Kho ổ D").
6. Ổ vắng mặt: thẻ mờ + biểu tượng ổ, thông báo nhỏ khi cắm/rút.
7. Không đổi: màn PIN, trình phát, Remote iPhone.

### Giai đoạn đề xuất
- K1: lõi nhiều Kho + danh sách gộp + phát/xoá/đổi tên + Cài đặt "Kho trên từng ổ" + chuyển cài đặt cũ + khoá chung.
- K2: nhập/tải thẳng theo ổ (mặc định cùng ổ, đổi được) + kiểm chỗ trống + dò trùng mọi Kho.
- K3: chuyển video giữa ổ, ổ vắng mặt/cắm lại, đổi PIN đồng bộ, nhãn ổ trên Remote.
- Trước khi code: vẽ các màn trong bản vẽ tổng (trang Kho riêng) để duyệt.

## Phần 2 — App ViSUBLY trên TV và tích hợp vào ViTVOS (hệ sinh thái DuyTheEgg)

### Hiện trạng
- **ViTVOS 1.9.0** (`D:\Projects\TV launcher\xiaomi-custom-home`, repo ndd2505/ViTVOS riêng tư): launcher Android TV tự viết cho Xiaomi A Pro 55 (Google TV, RAM 2 GB). Java thuần, build không Gradle (javac Java 8 + d8, minSdk 26, không thư viện ngoài), giao diện dựng bằng code. Home có thanh ứng dụng + hàng TV360 / YouTube / Steam; menu nhanh (HDMI, Wake-on-LAN bật PC, hẹn giờ tắt…); remote điện thoại cổng 8765; PC companion Python cổng 8766 (Steam, YouTube); cài/cập nhật qua ADB từ PC. Trang app: duytheegg.xyz/vitvos/.
- **DuyTheEgg:** duytheegg.xyz là trang chính, mỗi sản phẩm là một "satellite" trên subdomain riêng (visubly.duytheegg.xyz là website ViSUBLY, Worker `visubly-site`, có `/download/windows|portable`).
- **ViSUBLY trên PC đã có sẵn cho thiết bị khác** (`src/main/airplay-server.js`, cổng 3588): Bonjour `_visubly._tcp` (ghi chú "cho app native"), ghép nối thiết bị (request-pairing → PC hiện Cho phép/Từ chối → token lâu dài), `/api/videos` (thư viện), `/api/video/:id` (phát theo Range), `/api/hls/...` (chuyển mã), `/api/thumb`, Kho riêng `/api/vault` (direct / hls / tx, mở bằng PIN, lưu vị trí xem tiếp), HTTPS bằng tên `<id>.lan…` (Let's Encrypt).
- → App TV chủ yếu là một client mới của API sẵn có; phía PC sửa ít.

### Các phương án
- **A (đề xuất): app riêng "ViSUBLY TV" + ViTVOS thêm hàng "ViSUBLY".** App phát riêng thì lỗi trình phát không kéo Home sập; cập nhật độc lập; cài được trên TV Android khác. Ký cùng khoá với ViTVOS → hai app tin nhau bằng quyền "signature": ViTVOS đọc "Tiếp tục xem / Mới thêm" từ ViSUBLY TV qua ContentProvider riêng, bấm ô là phát luôn (deep link).
- B: nhét trình phát vào APK ViTVOS: ít app hơn nhưng launcher phình to trên TV RAM 2 GB, lỗi trình phát làm sập Home, và build không Gradle khó thêm thư viện phát video.
- C: mở web Remote trong WebView/trình duyệt TV: nhanh nhất nhưng nặng trên TV 2 GB, D-pad kém, không xuất âm thanh nguyên bản (passthrough). Chỉ đáng làm bản thử.

### Nên làm (bản đầu)
1. Tìm PC tự động (mDNS `_visubly._tcp`), ghép nối một lần: TV gửi yêu cầu → PC hiện "Cho phép / Từ chối" (luồng giống iPhone), TV lưu token.
2. Duyệt Thư viện (thư mục PC đang mở) và Kho riêng (khi PC bật "Hiện trên thiết bị"): lưới ảnh bìa, điều khiển D-pad, nhóm theo thư mục.
3. Trình phát Media3/ExoPlayer: phát thẳng khi TV giải mã được; HLS byte-range của Kho; còn lại PC chuyển mã (tx) như với iPhone; phụ đề SRT/VTT; chọn tiếng; tua bằng D-pad; xem tiếp đồng bộ với PC và iPhone.
4. Mở Kho bằng PIN trên TV (bàn phím số trên màn hình), dùng chung giới hạn sai PIN với PC.
5. ViTVOS: ô ViSUBLY trên thanh ứng dụng + hàng "ViSUBLY · Tiếp tục xem".
6. PC đang tắt/ngủ: nút "Bật PC" (ViTVOS đã có Wake-on-LAN) rồi chờ ViSUBLY trên PC lên (cần ViSUBLY tự chạy cùng Windows và tự bật server cho thiết bị đã ghép).

### Có thể làm thêm (sau)
- "Phát trên TV" từ app PC hoặc từ iPhone Remote (TV làm máy nhận như Chromecast trong nhà).
- Thanh tua có hình xem trước: dùng lại gói hình VSP1 của 1.6.2 (PC gửi hình 240×135), TV không phải tự giải mã.
- Video HDR10/Dolby Vision xem trên TV đúng màu (trình phát Chromium trên PC không làm tốt HDR).
- Âm thanh Dolby/DTS: TV/soundbar giải mã hoặc passthrough được, nên video Dolby/DTS mà trình phát PC không giải mã được vẫn xem được trên TV.
- Phụ đề AI tiếng Việt (khi có) hiện trên TV.
- Gộp remote iPhone của ViSUBLY và ViTVOS.

### Tối ưu
- **Ưu tiên phát thẳng, tránh chuyển mã:** TV báo danh sách codec nó giải mã được khi ghép nối → PC chọn direct / hls / tx chính xác. Nếu TV không có AV1 phần cứng thì Kho nên nén HEVC (gần như mọi TV Google TV có HEVC 10-bit); nếu không, mỗi lần xem PC phải chuyển mã sang H.264 (tốn GPU, giảm chất lượng).
- **Mạng:** Kho HEVC 1080p ~3 Mbps là dư cho Wi-Fi; chuyển mã chỉ một luồng mỗi lúc.
- **RAM 2 GB:** giao diện View thường (như ViTVOS), ảnh bìa ≤ 320 px, cache có giới hạn, không hiệu ứng mờ; bộ đệm ExoPlayer giới hạn (~30–50 MB).
- **PC:** giữ PC thức khi TV đang phát (đã có cơ chế cho Remote).
- **Bảo mật:** token thiết bị như iPhone; Kho chỉ qua HTTPS (tên `<id>.lan…`) hoặc ghim chứng chỉ khi ghép; PC khoá Kho → TV dừng ngay (khoá media đổi).
- **Phát hành:** APK đính kèm GitHub Release của ViSUBLY (`ViSUBLY-TV-<ver>.apk`) + `/download/tv` trên visubly.duytheegg.xyz; cài/cập nhật qua companion ViTVOS (ADB) — trùng kế hoạch "APK auto-update via companion" của ViTVOS. Trang /vitvos/ và website ViSUBLY thêm mục "Trên TV"; chính sách ghi rõ app TV chỉ dùng mạng trong nhà, không thu thập dữ liệu. (Sửa website = deploy → hỏi trước.)
- **Build:** app TV nên dùng Gradle + Media3 (dự án riêng, không ảnh hưởng ViTVOS). Giữ kiểu không Gradle thì phải tự tải và dex các thư viện Media3/Guava → tốn công bảo trì.

### Chưa biết / cần kiểm khi ở cạnh TV
- Bộ giải mã của TV (AV1? HEVC 10-bit? Dolby Vision? passthrough?). Đã thử đọc qua ADB ngày 08/12 nhưng TV báo "unauthorized" (có thể đã hiện hộp thoại cho phép gỡ lỗi trên TV). Cần cho phép lại rồi đọc `media_codecs*.xml`.
- TV dùng Wi-Fi hay dây mạng.

### Giai đoạn đề xuất cho TV
- TV1: app ViSUBLY TV tối thiểu: tìm + ghép PC, duyệt Thư viện, phát thẳng/chuyển mã, phụ đề, xem tiếp.
- TV2: Kho riêng trên TV (PIN, HLS Kho), hàng "Tiếp tục xem" trên ViTVOS, Bật PC.
- TV3: "Phát trên TV" từ PC/iPhone, hình xem trước khi tua, âm thanh passthrough, phát hành APK qua website + companion.
- Phía PC cần thêm: loại thiết bị "TV" khi ghép nối, endpoint nhận danh sách codec, HTTPS hoặc ghim chứng chỉ cho TV, endpoint "Tiếp tục xem" gộp, (sau) kênh lệnh "Phát trên TV".

## Tổng hợp cả hai
- Hai việc liên quan qua API Kho: app TV đọc `/api/vault`. Làm Kho nhiều ổ trước thì API trả danh sách gộp và TV tự hưởng; TV chỉ thêm nhãn ổ / trạng thái "ổ vắng mặt".
- Có thể làm song song: Kho nhiều ổ sửa phần lõi app PC; app TV là project mới.
- Thứ tự đề xuất: K1 → TV1 (song song được) → K2 + TV2 → K3 + TV3.
- Quyết định chung: định dạng nén mặc định của Kho (HEVC nếu TV không có AV1) ảnh hưởng cả hai.

## Câu hỏi cần người dùng chọn
1. Kho: một PIN chung cho mọi Kho (đề xuất) hay mỗi Kho một PIN?
2. Video lấy từ ổ C vào Kho ổ nào (gợi ý E, còn trống nhiều nhất)?
3. Nhãn ổ trên thẻ video: hiện luôn hay chỉ trong menu ⋯?
4. TV: phương án A (app riêng ViSUBLY TV + hàng trên ViTVOS)?
5. TV: dùng Gradle + Media3 cho app TV?
6. Làm Kho nhiều ổ trước, TV trước, hay song song?

## Quyết định của người dùng (08/12/2026)
Bản đang dùng để thảo luận: Claude Doc https://claude.ai/artifact/Hrvw3rG417EFE2Bdv97UKx (đọc bình luận ở đó trước).

1. Một PIN chung cho mọi Kho. Thêm **chìa khoá tổng của admin**: một file trong project trên máy, nằm trong `.gitignore`, mở được Kho khi người dùng hoặc chính chủ quên mật khẩu.
   - Lưu ý: Chính sách quyền riêng tư hiện ghi "chúng tôi không giữ mã PIN hay mã khôi phục". Mở được Kho của người dùng khác thì phải công khai và để người dùng tự bật.
   - Thiết kế đề xuất: cặp khoá admin; khoá công khai trong app, mỗi Kho có khoá giữ thêm một bản khoá chủ niêm phong bằng khoá đó; file khoá bí mật có mật khẩu, không đồng bộ lên đám mây; mở bằng lệnh riêng.
   - Đã chốt (08/12): chìa khoá tổng **chỉ cho Kho trên PC của chủ**. Bản app phát hành không mang khoá công khai, nên Kho của người dùng không có bản sao; chính sách quyền riêng tư giữ nguyên.
2. Video từ ổ C: mặc định vào Kho ổ E; người dùng tự đổi được.
3. Không có nhãn ổ trên thẻ; giao diện là một Kho thống nhất.
4. App TV làm theo phương án A, đủ tính năng; phần Kho trên TV vẫn thiết kế, duyệt và code bình thường nhưng ẩn, chưa mở cho người dùng.
5. App TV build bằng Gradle + Media3.
6. Làm lần lượt: Kho trước, app TV sau. Chưa bắt đầu; người dùng cân nhắc thêm.

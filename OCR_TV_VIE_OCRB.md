# Tài liệu kỹ thuật: Hệ thống OCR Tiếng Việt Offline (`vie + ocrb`)

Tài liệu mô tả chi tiết kiến trúc, mô hình, quy trình tiền xử lý ảnh ROI, hợp nhất dữ liệu 2 mặt và quy đổi ĐVHC 2 cấp của hệ thống **OCR TV (`vie + ocrb`)** đang chạy hoàn toàn offline trên trình duyệt trong dự án `ID_Scan`.

---

## 1. Lý do chuyển từ `Windows.Media.Ocr` sang `Tesseract.js (vie + ocrb)`

* **Giới hạn của `Windows.Media.Ocr`:** Microsoft không phát hành gói nhận dạng OCR Tiếng Việt (`Language.OCR~~~vi-VN`) cho `Windows.Media.Ocr` trên Windows 10/11. Do đó engine tích hợp của Windows luôn rơi về `en-US` và ép dấu tiếng Việt sang ký tự Tây Âu (`HÀ CẨM NHIÊN` → `HẢ CẢM NHIÉN`, `Thành phố Bạc Liêu` → `Thånh ph6 Bac Liéu`, `Date of expiry` → `Dßte otAbkÅir!3S`).
* **Giải pháp `vie + ocrb` (100% Offline, Zero-Python):** Tận dụng trực tiếp `Tesseract.js` (SIMD LSTM WebAssembly) đã có sẵn trong `lib/tess/`, chạy trong Web Worker trên trình duyệt PC mà không cần cài Python, GPU hay quyền Administrator.

---

## 2. Thành phần mô hình & thư viện offline (`lib/tess/`)

| Tệp trong `lib/tess/` | Dung lượng | Nguồn / Loại | Vai trò |
| :--- | ---: | :--- | :--- |
| `vie.traineddata.gz` | ~11.87 MB | `tesseract-ocr/tessdata_best` (LSTM float32) | Đọc chữ Tiếng Việt có dấu đầy đủ (Họ tên, Địa chỉ, Ngày cấp) ở mặt trước & mặt sau |
| `ocrb.traineddata.gz` | ~1.31 MB | `Shreeshrii/tessdata_ocrb` (`ocrb_int` LSTM int8) | Chuyên font ICAO **OCR-B** đọc 3 dòng MRZ mặt sau CCCD (giảm nhầm `<` thành `K/X/S`) |
| `eng.traineddata.gz` | ~1.98 MB | `tessdata_fast` (LSTM) | Dự phòng tự động nếu `ocrb.traineddata.gz` không nạp được |
| `tesseract.min.js` & `worker.min.js` | ~190 KB | Tesseract.js v5 | Quản lý Web Worker chạy ngầm, không làm đơ giao diện |
| `tesseract-core-simd-lstm.wasm` (+ `.js`) | ~6.8 MB | WASM SIMD LSTM | Nhân suy luận WebAssembly tăng tốc trên CPU hiện đại |

Cấu hình nạp offline trong `lib/qr_db.js`:
```js
{
  workerPath: '/lib/tess/worker.min.js',
  corePath: '/lib/tess',
  langPath: '/lib/tess',
  cacheMethod: 'none'
}
```
* **Worker `vie` (`getViOcrWorker`):** `tessedit_pageseg_mode = '6'` (khối văn bản đồng nhất), `preserve_interword_spaces = '1'`.
* **Worker `ocrb` (`getMrzWorker`):** `tessedit_char_whitelist = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<'`, `tessedit_pageseg_mode = '6'`, `preserve_interword_spaces = '0'`.

---

## 3. Luồng trích xuất phân tầng (Multi-Tier Pipeline)

```mermaid
flowchart TD
    A["Ảnh CCCD (Điện thoại / Import PC)"] --> B["Nắn phẳng & xoay đúng chiều"]
    B --> B1["warpedCanvas (gốc sạch cho QR/OCR)"]
    B --> B2["outputCanvas (lọc màu cho in A4/Word)"]
    B1 --> C{"Tier 1 & 2: Quét mã QR<br/>(Live ĐT / ZXing-WASM / jsQR)"}
    C -- "Đọc được QR" --> OK["Điền form + Quy đổi ĐVHC 2 cấp<br/>(Độ chính xác 100%)"]
    C -- "Không có / Mờ QR" --> D{"Phân loại mặt thẻ"}
    D -- "Mặt trước" --> E["Tier 4: Tesseract vie trên ROI phải<br/>(x: 27.5%..99%, y: 21%..98%)"]
    D -- "Mặt sau" --> F["Tier 3: Tesseract ocrb (MRZ đáy)<br/>+ Tesseract vie (Ngày cấp / Cư trú 2024)"]
    E --> G{"Đã có đủ 2 mặt<br/>cùng 1 người?"}
    F --> G
    G -- "Có" --> H["Hợp nhất 2 mặt (fuseFrontAndBack)<br/>Đối chiếu CCCD, Ngày sinh, Giới tính, Họ tên, Ngày cấp"]
    G -- "Chưa" --> I["Điền tạm 1 mặt & chờ mặt còn lại"]
    H --> OK
```

---

## 4. Cắt vùng ROI & Tiền xử lý khử nền hoa văn (`buildCleanTextCanvas`)

### 4.1. Cắt ROI theo bố cục thẻ chuẩn ID-1 (`85.6 × 54 mm`)
Thẻ sau khi nắn phẳng được tách riêng `card.warpedCanvas` (không bị áp bộ lọc tăng sáng/contrast in ấn làm cháy nét chữ):

* **Mặt trước (`decodeFrontViaWindowsOcr`):** Cắt cột thông tin bên phải **`rx = 0.275, ry = 0.21, rw = 0.715, rh = 0.77`** (phóng tối đa `1500px`).
  * **Lợi ích:** Loại bỏ hoàn toàn Quốc huy (góc trên trái), ảnh chân dung (giữa trái), quốc hiệu trên cùng và dòng *"Có giá trị đến / Date of expiry"* ở góc dưới trái (`x < 0.28`) — tránh dính rác vào địa chỉ.
  * Hỗ trợ cả bố cục **CCCD gắn chip 2021** (*Họ và tên*, *Nơi thường trú*) lẫn **Thẻ Căn cước 2024** (*Họ, chữ đệm và tên khai sinh*).
  * Tách riêng *Quê quán / Place of origin* để không trộn vào *Nơi thường trú / Place of residence*.
* **Mặt sau (`decodeBackCardComplete`):** Chạy song song 2 vùng:
  * **Phần trên (`rx = 0.02, ry = 0.02, rw = 0.96, rh = 0.62`):** Dùng Tesseract `vie` đọc **Ngày cấp** (*Ngày, tháng, năm* / *Ngày cấp*) và **Nơi cư trú** (cho mẫu Thẻ Căn cước 2024).
  * **Phần đáy (`rx = 0.01, ry = 0.60, rw = 0.98, rh = 0.39`):** Dùng Tesseract `ocrb` đọc 3 dòng TD1 MRZ (`IDVNM...`).

### 4.2. Thuật toán khử nền hoa văn CCCD
Nền thẻ CCCD có hoa văn xanh-hồng chống giả, còn chữ in có màu đen và số CCCD có màu đỏ đậm:
1. **Tính cường độ mực (`ink`):** `ink = min(R, G, B) * 0.55 + luma * 0.45`. Phép `min(R, G, B)` giúp cả mực đen lẫn số CCCD màu đỏ đậm đều có giá trị tối rõ rệt, trong khi nền xanh/hồng nhạt giữ mức sáng cao.
2. **Chuẩn hóa độ sáng cục bộ (Integral Image):** Tính trung bình vùng lân cận bán kính `16..36 px` theo độ phức tạp $O(1)$/pixel để triệt tiêu bóng đổ và ánh đèn không đều.
3. **Nén tương phản mượt:** Đẩy nền sáng về trắng tinh `255` nhưng giữ viền chữ anti-aliased ở mức xám (không nhị phân hóa gắt) — định dạng tối ưu nhất cho mạng LSTM của Tesseract.

---

## 5. Làm sạch MRZ & Hợp nhất dữ liệu 2 mặt

### 5.1. Quy tắc làm sạch dòng 3 MRZ (`cleanMrzNameLine`)
Dựa trên quy tắc âm tiết tiếng Việt để loại bỏ lỗi nhận nhầm ký tự đệm `<`:
* Xóa cụm đệm thừa cuối dòng (`K`, `KK`, `X`, `S`, `C`, ký tự đơn lẻ phi nguyên âm).
* Xóa `K` thừa dính trước phụ âm đầu từ ở từ thứ 2 trở đi (tiếng Việt không có cụm `KL, KN, KM, KT, KP, KB, KD, KV, KQ, KS, KX, KC, KR` → `KLONG → LONG`, `KLIEM → LIEM`).
* Xóa phụ âm cuối không tồn tại trong tiếng Việt (`[SKXZFJWQV]+$` → `NHIENS → NHIEN`, `NHUNGK → NHUNG`, `LIEMX → LIEM`).
* Xóa phụ âm rác dính sau âm cuối đã hoàn chỉnh trong khi vẫn bảo toàn `NG / NH / CH` (`TRANC → TRAN`, `NHIENL → NHIEN`, giữ nguyên `LONG`, `NHUNG`, `LINH`, `THẠCH`).

### 5.2. Thứ tự ưu tiên hợp nhất từng trường (`fuseFrontAndBack`)

| Trường thông tin | Nguồn ưu tiên (từ cao xuống thấp) | Kiểm tra chéo |
| :--- | :--- | :--- |
| **Số CCCD** | `QR` > `MRZ (check-digit 9 số ✓)` > `OCR mặt trước (12 số)` > `MRZ thô` | Báo xung đột (tô vàng) nếu 2 mặt lệch CCCD |
| **Giới tính** | `QR` > **Chữ số thứ 4 của CCCD 12 số** (chẵn = Nam, lẻ = Nữ) > `MRZ` > `OCR` | Tự sửa nếu OCR mặt trước nhận sai Nam/Nữ |
| **Ngày sinh** | `QR` > `MRZ (check-digit ngày sinh ✓)` > `OCR khớp năm sinh CCCD` > `OCR` | Đối chiếu năm sinh với chữ số thứ 5–6 của CCCD |
| **Họ và tên** | `QR` > **Ghép DP giữa OCR `vie` (dấu) + MRZ `ocrb` (khung chữ chuẩn)** | Bỏ từ rác đầu/cuối OCR, chuẩn hóa họ/tên đệm (`TH→THỊ`, `IAM→LÂM`, `NGUYÉN→NGUYỄN`) |
| **Địa chỉ gốc** | `QR` > `OCR Mặt trước (CCCD 2021)` > `OCR Mặt sau (Căn cước 2024)` | Tự lọc bỏ `Quê quán` & `Date of expiry` |
| **Ngày cấp** | `QR` > `OCR Mặt sau (vie)` > `OCR Mặt trước` | Lọc năm hợp lệ `2014..hiện tại` |

### 5.3. Quy đổi ĐVHC 3 cấp → 2 cấp chống lỗi OCR
* **Tỉnh/TP (`findProvinceCode`):** Hỗ trợ bảng tra không khoảng trắng (`provinceAliasCompact`: `BacLiéu` → `baclieu` → mã `96`) + chuẩn hóa lỗi số thay chữ (`ph6 → pho`, `kh0m → khom`) + fuzzy matching Levenshtein ≤ 1.
* **Xã/Phường (`matchCommuneCandidates`):** Bổ sung fuzzy fallback Levenshtein ≤ 1 cho tên xã/phường ≥ 4 ký tự bị OCR lệch 1 chữ cái.

---

## 6. Giao diện & Vận hành trên `pc.html`

* **Badge trạng thái:** Hiển thị **`OCR TV (vie) ✓`** (xanh lá) trên thanh tiêu đề bảng nhập DB; chuyển sang `⏳ Đang nạp OCR TV...` ở lần chạy đầu tiên (~1–2 giây nạp file `.traineddata.gz` vào Web Worker, các lần sau chạy ngay từ RAM) rồi thành **`OCR TV (vie + ocrb) ✓`**.
* **Nút thao tác:**
  * **`🔍 OCR`**: Chạy lại OCR Tiếng Việt (`vie`) trên ảnh đang chọn và tự hợp nhất nếu đã có mặt sau.
  * **`🔀 Ghép 2 mặt`**: Chủ động đọc & đối chiếu cặp ảnh Mặt trước + Mặt sau gần nhất.
* **Thanh đối chiếu (`#dbFusionBar`):** Liệt kê chi tiết các trường đã xác thực check-digit hoặc tự sửa (ô xanh lá = đã tự sửa theo MRZ/CCCD; ô vàng = cần người dùng kiểm tra lại).
* **Đồng bộ file lưu trữ:** Sau khi hợp nhất xong, tự động đổi tên chuẩn `SoCC_Ho_Va_Ten_MatTruoc_yyyyMMdd.jpg` / `SoCC_Ho_Va_Ten_MatSau_yyyyMMdd.jpg` cho cả 2 mặt trong `D:\GPLX\ID_Img`.

---

## 7. Danh sách tệp nguồn liên quan

* `lib/tess/vie.traineddata.gz` — Model LSTM Tiếng Việt (`tessdata_best`).
* `lib/tess/ocrb.traineddata.gz` — Model LSTM OCR-B cho MRZ (`ocrb_int`).
* `lib/qr_db.js` — Toàn bộ logic `getViOcrWorker`, `getMrzWorker`, `buildCleanTextCanvas`, `cleanMrzNameLine`, `parseFrontOcrLines`, `parseBackOcrLines`, `fuseVietnameseName`, `fuseFrontAndBack`, `findProvinceCode`, `matchCommuneCandidates`.
* `pc.html` — Tách `warpedCanvas` / `outputCanvas`, giao diện badge `OCR TV`, nút `🔀 Ghép 2 mặt` và thanh `#dbFusionBar`.
* `server.cs` — Phục vụ tĩnh `/lib/tess/*.gz`, `*.wasm`, `*.js` với MIME type chuẩn và giữ `/api/ocr/front` (`Windows.Media.Ocr`) làm fallback cuối cùng cho phần chữ số.

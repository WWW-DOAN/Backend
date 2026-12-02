# Zaho Chat — Hệ Thống Tin Nhắn Tức Thời Phân Tán (Microservices)

> **Đồ án môn học Lập trình WWW (Java) — Nhóm 10 | Lớp DHKTPM18CTT**
> Kiến trúc Microservices kết hợp Spring Boot 3.4 (Java 21), Node.js/TypeScript, Mediasoup SFU WebRTC, Redis, RabbitMQ và MariaDB.

---

## 1. Kiến trúc & Các Service Thành Phần (13+ Containers)

| Service / Container | Công nghệ | Cổng (Nội bộ / Public) | Vai trò chính |
| :--- | :--- | :--- | :--- |
| **`nginx`** | Nginx 1.27 Alpine | `80` / `4321` | Reverse Proxy & Ingress (`/api`, `/graphql`, `/ws`, `/api-docs`) |
| **`api-gateway`** | Node.js / Express / Apollo | `3000` | JWT Auth Filter, In-memory Rate Limiter, GraphQL, Swagger UI (`/api-docs`) |
| **`auth-service`** | Node.js / TypeScript | `3001` | Đăng ký, Đăng nhập, OTP Email, JWT, Quản lý User & Bạn bè |
| **`chat-service`** | Node.js / TypeScript | `3003` | Hội thoại 1-1 & Nhóm, Tin nhắn, Ghim, Poll bình chọn, Cloud Files, Group Settings |
| **`realtime-service`** | **Java 21 / Spring Boot 3.4** | `8080` | STOMP WebSocket (`/ws`), Presence, Typing, Báo hiệu WebRTC 1-1 |
| **`ai-chatbot-service`**| **Java 21 / Spring Boot 3.4 + Spring AI** | `3005` | Trợ lý ảo **ZAi**, tóm tắt hội thoại nhóm, gợi ý trả lời |
| **`sfu-service`** | Node.js / Mediasoup | `4000`, media `40000–40099` UDP/TCP | Gọi thoại/video nhóm, định tuyến media WebRTC |
| **`coturn`** | Coturn | `3478, 5349` (Host) | STUN/TURN Server hỗ trợ NAT Traversal cho WebRTC 1-1 |
| **`mariadb` (x3)** | MariaDB 11 | `3306` | Database-per-Service: `auth_service`, `chat_service`, `ai_chatbot_service` |
| **`redis`** | Redis 7 Alpine | `6379` | Presence cache, Pub/Sub, Rate limit store, SFU state |
| **`rabbitmq`** | RabbitMQ 3 Management | `5672` / `15672` | AMQP Event Bus (`user.created`, `chat.events`) |

---

## 2. Hướng dẫn Cài đặt & Chạy Nhanh (Clone & Run)

### Yêu cầu môi trường
- **Docker** & **Docker Compose** (khuyên dùng Docker Desktop 4.x+)
- **Node.js 20+** (nếu chạy `Frontend_Web` ở máy local)
- **Java 21 + Maven** (chỉ cần nếu chạy unit test Java bên ngoài Docker)

### Bước 1: Clone repository & cấu hình biến môi trường
```bash
git clone https://github.com/WWW-DOAN/Backend.git
cd Backend
cp .env.example .env
```
*(Các giá trị mặc định trong `.env.example` như DB password, JWT secret, RabbitMQ, Redis đã được cấu hình sẵn để chạy ngay ở môi trường local. Điền thêm `CLOUDINARY_*` hoặc `AI_API_KEY` nếu muốn test upload ảnh/ZAi).*

Để nhận OTP khi đăng ký, đăng nhập bằng OTP và quên mật khẩu, cấu hình email gửi trong `Backend/.env`:

```dotenv
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your-sender@gmail.com
SMTP_PASS=your-google-app-password
SMTP_FROM=
```

Bật Xác minh 2 bước cho Gmail gửi, sau đó tạo [Mật khẩu ứng dụng Google](https://support.google.com/accounts/answer/185833?hl=vi) để điền vào `SMTP_PASS`. `SMTP_USER` là Gmail dùng để gửi thư; người nhận là email nhập trên giao diện. `SMTP_FROM` để trống sẽ dùng địa chỉ gửi này. Không dùng mật khẩu đăng nhập Gmail thông thường.

Sau khi sửa `.env`, áp dụng lại cấu hình và mã nguồn bằng `docker compose up -d --build --no-deps auth-service`. Chỉ báo gửi OTP thành công khi máy chủ SMTP đã chấp nhận thư; thiếu cấu hình hoặc gửi lỗi sẽ trả lỗi và cho phép yêu cầu lại. Nếu API báo thành công nhưng chưa thấy email, kiểm tra cả thư Spam.

### Bước 2: Khởi động toàn bộ Backend bằng Docker Compose
```bash
docker compose up -d --build
```
Hệ thống sẽ tự động:
1. Khởi tạo 3 database MariaDB (`auth_service`, `chat_service`, `ai_chatbot_service`), Redis và RabbitMQ.
2. Chạy `auth-service-db-init` và `chat-service-db-init` để tạo bảng và nạp dữ liệu mẫu (seed data).
3. Khởi động toàn bộ các microservice và Nginx tại `http://localhost:4321`.

Kiểm tra trạng thái các container và healthcheck:
```bash
docker compose ps
curl http://localhost:4321/health
```

### Bước 3: Khởi động Frontend (`Frontend_Web`)
```bash
git clone https://github.com/WWW-DOAN/Frontend_web.git
cd Frontend_web
npm install
# Tạo file .env với:
# NEXT_PUBLIC_API_BASE_URL=http://localhost:4321
# NEXT_PUBLIC_SOCKET_URL=http://localhost:4321
npm run dev
```
Truy cập ứng dụng tại **`http://localhost:3000`**.

---

## 3. Tài liệu API (Swagger / OpenAPI & Postman)

* **Swagger UI (Tổng hợp qua API Gateway):**
  `http://localhost:4321/api-docs`
* **OpenAPI 3.0 Spec:** [`docs/openapi.yaml`](./docs/openapi.yaml)
* **Spring Boot Swagger UI (Java Services):**
  * `realtime-service`: `http://realtime-service:8080/swagger-ui.html` (nội bộ)
  * `ai-chatbot-service`: `http://ai-chatbot-service:3005/swagger-ui.html` (nội bộ)
* **Postman Collection:**
  Import file [`docs/Zaho_Chat_API.postman_collection.json`](./docs/Zaho_Chat_API.postman_collection.json) vào Postman để test đầy đủ cả Happy Path và Error Cases (`400`, `401`, `403`, `404`, `409`).

### 3.1 Tin nhắn đã lưu (Saved Messages)

Mỗi người dùng có danh sách tin nhắn đã lưu riêng. Bảng `saved_messages` lưu
liên kết `(user_id, message_id)` với unique index để tránh lưu trùng; API kiểm
tra người dùng phải là thành viên cuộc trò chuyện trước khi lưu.

| Method | Endpoint | Mô tả |
| :--- | :--- | :--- |
| `GET` | `/api/saved-messages?cursor=&limit=` | Danh sách đã lưu, phân trang theo `saved_at` |
| `GET` | `/api/saved-messages/status/:messageId` | Kiểm tra trạng thái đã lưu |
| `POST` | `/api/saved-messages` | Lưu tin nhắn, body `{ "messageId": "..." }` |
| `DELETE` | `/api/saved-messages/:messageId` | Bỏ lưu tin nhắn |

Giao diện (`Frontend_web`):
- Biểu tượng **dấu trang** trên thanh điều hướng mở panel **Tin nhắn đã lưu**.
- Trong menu `...` của mỗi tin nhắn có mục **Lưu tin nhắn** / **Bỏ lưu tin nhắn**.
- Panel hiển thị tên cuộc trò chuyện, người gửi, nội dung rút gọn, thời gian lưu,
  hỗ trợ phân trang và bỏ lưu trực tiếp. Nhấn vào một mục sẽ mở đúng cuộc trò
  chuyện và làm nổi bật tin nhắn đã lưu.

### 3.2 Thao tác hàng loạt trên tin nhắn

`POST /api/messages/:conversationId/hide` nhận `{ "messageIds": [...] }`
(tối đa 100 tin mỗi yêu cầu) và trả về các ID đã ẩn cho tài khoản hiện tại.
`POST /api/messages/forward/batch` nhận `{ "requests": [...] }` với tối đa 10
yêu cầu có cùng cấu trúc như API chuyển tiếp một tin; `data.completed` chứa
các `forward_id` đã xử lý để giao diện chỉ thử lại phần còn lỗi.

Chat-service tự tạo bảng `hidden_messages` khi chạy ở môi trường phát triển.
Với cơ sở dữ liệu production tắt đồng bộ schema, tạo bảng trước khi cập nhật dịch vụ:

```sql
CREATE TABLE IF NOT EXISTS hidden_messages (
  user_id varchar(36) NOT NULL,
  message_id varchar(36) NOT NULL,
  conversation_id varchar(36) NOT NULL,
  PRIMARY KEY (user_id, message_id),
  KEY idx_hidden_user_conversation (user_id, conversation_id)
) ENGINE=InnoDB;
```

### 3.3 Hẹn giờ gửi tin nhắn

Các endpoint cần Bearer token và dùng tiền tố
`/api/conversations/:conversationId/scheduled-messages`:

| Method | Đường dẫn | Dữ liệu |
| :--- | :--- | :--- |
| `POST` | Tiền tố trên | `{ "content": "Nội dung", "scheduledAt": "2027-01-15T09:00:00+07:00" }` |
| `GET` | Tiền tố trên | Tùy chọn `status`, `offset` và `limit`; kết quả chứa `items` và `nextOffset` |
| `DELETE` | `/:id` sau tiền tố | Hủy lịch đang chờ của tài khoản hiện tại |

`scheduledAt` phải là thời điểm tương lai theo ISO 8601, có múi giờ (`Z` hoặc
`±HH:mm`). Nội dung hỗ trợ văn bản từ 1 đến 4.000 ký tự. Trạng thái lịch:
`PENDING`, `SENT`, `CANCELLED`, `FAILED`. Khi ở trạng thái `SENT`, ID lịch
cũng là ID tin nhắn. Worker của chat-service tự gửi khi đến giờ, lưu tin nhắn
và cập nhật lịch trong cùng giao dịch; nếu RabbitMQ mất kết nối, sự kiện
thông báo được thử lại riêng.
Khi tạo lịch, có thể gửi header `Idempotency-Key` (UUID) để gửi lại yêu cầu mà
không tạo bản trùng. Dùng lại khóa với nội dung hoặc thời điểm khác sẽ trả `409`.

Ở môi trường development, chat-service tự tạo bảng. Nếu production tắt đồng bộ schema,
tạo bảng dưới đây trước khi nâng cấp chat-service:

```sql
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id varchar(36) NOT NULL,
  conversation_id varchar(36) NOT NULL,
  sender_id varchar(36) NOT NULL,
  request_id varchar(36) NULL,
  content text NOT NULL,
  scheduled_at datetime(3) NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'PENDING',
  sent_at datetime(3) NULL,
  notified_at datetime(3) NULL,
  failure_reason varchar(255) NULL,
  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_scheduled_sender_conversation_time (sender_id, conversation_id, scheduled_at),
  KEY idx_scheduled_status_time (status, scheduled_at),
  KEY idx_scheduled_unpublished (status, notified_at, scheduled_at),
  UNIQUE KEY uq_scheduled_sender_request (sender_id, request_id)
) ENGINE=InnoDB;
```

---

## 4. Kiểm thử Tự động (Unit & Integration Tests)

### Java Spring Boot Services
```bash
cd realtime-service && mvn test
cd ../ai-chatbot-service && mvn test
```

### Node.js / TypeScript Services
```bash
cd auth-service && npm test
cd ../chat-service && npm test
cd ../api-gateway && npm test
```

## 5. Cuộc gọi thoại/video

Hỗ trợ gọi thoại/video 1-1 và nhóm. `sfu-service` chạy mặc định; Coturn dùng profile `calls`. Các tunnel dùng profile `cloudflare` hoặc `ngrok`.

Tài khoản mẫu: `nguyenvana@example.com` hoặc `tranthingb@example.com`, mật khẩu `password123`.

## Group calls

`docker compose up -d --build` includes `sfu-service`. The browser uses
`/api/conversations/:id/group-calls`, `/api/sfu/rooms`, and `/sfu/ws` through Nginx.
Only members who joined the active session can access its media resources.

For participants on other devices, set `SFU_ANNOUNCED_IP` in `Backend/.env` to
the server IP reachable by those devices. The default `127.0.0.1` is for browsers
on the Docker host. Publish/forward `SFU_MEDIA_PORT_MIN`–`SFU_MEDIA_PORT_MAX`
(default `40000`–`40099`) for UDP and TCP. HTTP tunnels carry signaling; media
still needs these reachable ports. The browser needs HTTPS or localhost for
microphone and camera access.

The SFU uses separate send/receive transports and resumes consumers after the
browser creates them, following the [mediasoup signaling documentation](https://mediasoup.org/documentation/v3/communication-between-client-and-server/).

Run `node tests/run-chat-regressions.cjs` from `Backend` with the Compose stack
running. It uses isolated fixture users and conversations, checks read cursors,
duplicate events, group sessions, SFU producers/consumers and access control,
then removes its database fixtures. Frontend read-state checks run with Node 22+
using `node --test tests/read-state.test.mjs` from `Frontend_web`.

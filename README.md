# Zalo Chat Application

## Tổng quan

Ứng dụng chat Zalo-like với các tính năng:
- Chat nhắn tin cá nhân và nhóm
- Pin/Unpin tin nhắn
- Gọi thoại/gọi video
- Quản lý bạn bè
- Tìm kiếm người dùng

## Yêu cầu

- Node.js 20+
- Docker & Docker Compose
- MySQL (MariaDB)
- Redis
- RabbitMQ

## Cài đặt

### 1. Clone và cài đặt Backend

```bash
cd Backend
# Cấu hình Backend/.env trước khi chạy
docker compose up -d --build --wait --wait-timeout 300
```

`Backend/.env` cần có `MYSQL_ROOT_PASSWORD`, `DB_PASS` (cùng giá trị),
`JWT_SECRET`, `JWT_REFRESH_SECRET`, `INTERNAL_API_KEY`. Các dịch vụ dùng chung
`INTERNAL_API_KEY`. Cấu hình AI và Cloudinary cần thông tin nhà cung cấp tương ứng.

API và WebSocket đi qua Nginx tại `http://localhost:4321`
(`NGINX_HTTP_PORT=4321`). Kiểm tra tại `http://localhost:4321/health`.
MariaDB, Redis và RabbitMQ chạy trong Docker; không cần cài riêng trên máy.

Cấu hình mặc định chạy đăng nhập, chat và realtime. Các dịch vụ tùy chọn dùng
profile: `calls` (coturn), `cloudflare` (cloudflared), `ngrok` (ngrok).
Chỉ bật tunnel khi cần truy cập từ bên ngoài.
`sfu-service` chạy mặc định cùng stack để phục vụ cuộc gọi nhóm.

### 2. Cài đặt Frontend

```bash
cd ../Frontend_web
npm ci
npm run dev
```

Đặt các biến sau trong `Frontend_web/.env`:

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:4321
NEXT_PUBLIC_SOCKET_URL=http://localhost:4321
```

Mở `http://localhost:3000/login`. Dữ liệu mẫu được tạo tự động và có thể đăng nhập
bằng `nguyenvana@example.com` / `password123` hoặc
`tranthingb@example.com` / `password123` để thử chat giữa hai tài khoản.

### 3. Quản lý backend

Chạy các lệnh sau trong thư mục `Backend`:

```bash
docker compose ps
docker compose logs --tail=100 auth-service chat-service api-gateway
docker compose stop
docker compose up -d --wait --wait-timeout 300
```

Database được lưu trong Docker volumes và được giữ lại khi dừng container.

## Hướng dẫn sử dụng

### Đăng ký tài khoản mới

1. Mở trình duyệt tại `http://localhost:3000`
2. Click "Đăng ký" 
3. Điền thông tin:
   - **Tên đăng nhập**: Ít nhất 3 ký tự
   - **Email**: Địa chỉ email hợp lệ
   - **Mật khẩu**: Ít nhất 6 ký tự
   - **Tên hiển thị**: Tên sẽ hiển thị trong chat

### Đăng nhập

1. Click "Đăng nhập"
2. Nhập **email** và **mật khẩu** đã đăng ký
3. Click nút đăng nhập

### Tạo cuộc trò chuyện mới

1. Click vào icon "Tin nhắn mới" (dấu +)
2. Tìm kiếm người dùng theo tên hoặc email
3. Chọn người để bắt đần chat

### Tạo nhóm chat

1. Click vào icon "Tin nhắn mới"
2. Click "Tạo nhóm"
3. Chọn thành viên từ danh sách bạn bè
4. Đặt tên nhóm và tạo

### Pin tin nhắn

1. Click chuột phải vào tin nhắn
2. Chọn "Ghim" để ghim tin nhắn lên đầu
3. Để bỏ ghim, click chuột phải và chọn "Bỏ ghim"

## API Endpoints

### Authentication
- `POST /api/auth/register` - Đăng ký
- `POST /api/auth/login` - Đăng nhập
- `POST /api/auth/refresh` - Refresh token
- `POST /api/auth/change-password` - Đổi mật khẩu

### Conversations
- `GET /api/conversations` - Danh sách cuộc trò chuyện
- `POST /api/conversations` - Tạo cuộc trò chuyện
- `GET /api/conversations/:id` - Chi tiết cuộc trò chuyện
- `DELETE /api/conversations/:id` - Xóa nhóm

### Messages
- `GET /api/conversations/:id/messages` - Danh sách tin nhắn
- `POST /api/conversations/:id/messages` - Gửi tin nhắn
- `DELETE /api/messages/:convId/:createdAt/:msgId` - Xóa tin nhắn
- `POST /api/conversations/:id/:createdAt/:msgId/pin` - Ghim tin nhắn
- `DELETE /api/conversations/:id/:createdAt/:msgId/pin` - Bỏ ghim tin nhắn
- `GET /api/conversations/:id/pins` - Danh sách tin nhắn đã ghim

### Friends
- `GET /api/friends` - Danh sách bạn bè
- `GET /api/friends/requests/pending` - Lời mời kết bạn
- `POST /api/friends/requests` - Gửi lời mời kết bạn
- `PUT /api/friends/requests/:id` - Chấp nhận/Từ chối

## Cấu trúc dự án

```
Backend/
├── api-gateway/     # API Gateway (Port 4321)
├── auth-service/    # Auth Service (Port 3001)
├── chat-service/    # Chat Service (Port 3003)
└── realtime-service/ # Realtime Service (Port 8080)

Frontend_Web/
├── src/
│   ├── app/         # Next.js pages
│   ├── common/     # Shared code (services, hooks, stores)
│   └── components/ # Reusable components
```

## Giải quyết vấn đề

### Không thể đăng nhập
- Kiểm tra backend đang chạy: `docker ps`
- Kiểm tra logs: `docker logs <container-name>`

### Tin nhắn không gửi được
- Kiểm tra kết nối WebSocket
- Kiểm tra logs của chat-service

### Lỗi kết nối database
- Kiểm tra MariaDB đang chạy: `docker ps | grep mariadb`
- Kiểm tra biến môi trường DB trong .env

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

## License

MIT

# Deploy backend (cách dễ nhất)

## Trên máy mới
1. Cài **Docker Desktop** (Win/Mac) hoặc `docker + docker compose` (Linux).
   (Không cần cài Java/Maven/Node — Dockerfile tự build từ source.)
2. Copy **toàn bộ folder `Backend`** sang máy mới.
3. Giữ nguyên file `.env`. **Chỉ sửa 2 dòng nếu đổi tài khoản ngrok:**
   ```
   NGROK_AUTHTOKEN=<token mới>
   NGROK_DOMAIN=<domain mới do ngrok cấp, vd: breezy-oblong-chip.ngrok-free.dev>
   ```
   (Lấy tại dashboard.ngrok.com → Your Authtoken / Domains. Các biến DB/JWT/AI giữ nguyên.)
4. Chạy:
   ```bash
   docker compose up -d --build
   ```
5. Kiểm tra:
   ```bash
   docker compose logs -f ngrok
   # thấy: url=https://<NGROK_DOMAIN>
   curl -H "ngrok-skip-browser-warning: true" https://<NGROK_DOMAIN>/health
   ```

## Frontend (Vercel)
Nếu domain ngrok đổi, vào Vercel → Settings → Environment Variables sửa:
```
NEXT_PUBLIC_API_BASE_URL=https://<domain mới>
NEXT_PUBLIC_SOCKET_URL=https://<domain mới>
```
rồi Redeploy. (Không thêm `/ws`.)

## Ghi chú
- Không cần IP public, không cần mở port — ngrok đi ra ngoài.
- Máy phải bật 24/7 thì backend mới online.
- Giới hạn ngrok free: 1 GB + 20.000 request/tháng, 3 endpoint.
- Gọi video (SFU/coturn UDP) **không** đi qua tunnel; chat + WebSocket thì OK.
- Nếu lỗi `ngrok`: kiểm tra token còn hạn và domain đúng tài khoản.

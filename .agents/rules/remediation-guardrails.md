\# REMEDIATION GUARDRAILS (BẮT BUỘC MỌI BATCH)

1\. Đọc đúng file chi tiết A1..A6 trước khi sửa, KHÔNG chỉ dựa vào tóm tắt 1 dòng trong BAO\_CAO\_KIEM\_TOAN\_FULLSTACK.md.

2\. Luôn lập Implementation Plan liệt kê chính xác file SQL / Backend / Frontend sẽ sửa và đợi xác nhận trước khi ghi code.

3\. Tuyệt đối CẤM viết unit/e2e test dạng `fs.readFileSync` + regex. Mọi lỗi P0/P1 phải có test thực thi:

&#x20;  - Backend/SQL: chạy trên PostgreSQL sạch (schema\_base.sql + migrations) bằng role `app\_runtime` (NOBYPASSRLS).

&#x20;  - Frontend: chạy Playwright hoặc Vitest/RTL test tương tác thật, không chỉ `renderToStaticMarkup`.

4\. Mọi thay đổi API/Socket/Schema phải cập nhật đồng bộ cả 3 tầng (SQL Migration ↔ Backend ↔ Frontend) trong cùng Batch.

5\. Không tạo fallback ngầm về `'DEFAULT'`, không mở rộng quyền cho `app\_runtime`, không dùng `rejectUnauthorized: false`.

6\. Sau khi chạy test pass, cập nhật trạng thái trong `docs/audit-full/FIX\_TRACKER.md`.


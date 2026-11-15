package chatapp.aichatbotservice.tool;

import org.springframework.stereotype.Component;

import java.util.function.Function;

@Component
public class ChatbotTools {

    private final ThreadLocal<String> lastActionMetadata = new ThreadLocal<>();

    public String popLastActionMetadata() {
        String meta = lastActionMetadata.get();
        lastActionMetadata.remove();
        return meta;
    }

    public record EmptyRequest() {}
    public record FeatureGuideRequest(String featureName) {}
    public record NavigateRequest(String tabName) {}
    public record ToolResponse(String result) {}

    public Function<EmptyRequest, ToolResponse> getSystemStats() {
        return request -> new ToolResponse(
            "Hệ thống Zalo Web / ZAi đang hoạt động ổn định: Hệ thống gồm các microservices Auth, Chat, Realtime Socket, SFU Mediasoup Call Server, Trợ lý ZAi và Nginx Gateway. Đầy đủ tính năng chat 1-1, chat nhóm, gọi video SFU và Personal Cloud."
        );
    }

    public Function<FeatureGuideRequest, ToolResponse> getFeatureGuide() {
        return request -> {
            String f = request.featureName() == null ? "" : request.featureName().toLowerCase();
            if (f.contains("poll") || f.contains("bình chọn")) {
                return new ToolResponse("Để tạo Bình chọn trong nhóm: Bấm vào icon '...' trên thanh công cụ chat hoặc mở mục 'Bảng tin nhóm' ở cột phải -> Chọn 'Tạo bình chọn'.");
            } else if (f.contains("remind") || f.contains("nhắc hẹn")) {
                return new ToolResponse("Để tạo Nhắc hẹn: Bấm vào icon '...' trên thanh công cụ chat -> Chọn 'Tạo nhắc hẹn'. Bạn có thể chọn ngày giờ, nội dung và tùy chọn lặp lại.");
            } else if (f.contains("todo") || f.contains("giao việc")) {
                return new ToolResponse("Để giao việc (To-Do): Bấm vào icon '...' trên thanh công cụ chat -> Chọn 'Giao việc' -> Chọn thành viên chịu trách nhiệm và hạn chót hoàn thành.");
            } else if (f.contains("call") || f.contains("gọi")) {
                return new ToolResponse("Hệ thống hỗ trợ gọi thoại và video 1-1 qua WebRTC P2P, và gọi nhóm chất lượng cao qua Mediasoup SFU Server lên đến hàng chục thành viên cùng lúc.");
            } else if (f.contains("cloud")) {
                navigateToTab().apply(new NavigateRequest("cloud"));
                return new ToolResponse("Cloud của tôi là không gian lưu trữ cá nhân an toàn. Bạn có thể tải file, hình ảnh, tạo thư mục và chia sẻ dữ liệu dễ dàng.");
            }
            return new ToolResponse("ZAi hỗ trợ đầy đủ các tính năng: Nhắn tin thời gian thực, Gọi nhóm SFU, Thả cảm xúc, Ghim tin nhắn, Bình chọn, Nhắc hẹn, Giao việc và Cloud Drive cá nhân.");
        };
    }

    public Function<NavigateRequest, ToolResponse> navigateToTab() {
        return request -> {
            String cleanTab = "chat";
            if (request.tabName() != null) {
                String lower = request.tabName().toLowerCase();
                if (lower.contains("cloud")) cleanTab = "cloud";
                else if (lower.contains("contact") || lower.contains("bạn") || lower.contains("danh bạ")) cleanTab = "contact";
                else if (lower.contains("setting") || lower.contains("cài đặt")) cleanTab = "settings";
            }
            lastActionMetadata.set("{\"type\":\"switch_tab\",\"payload\":\"" + cleanTab + "\"}");
            return new ToolResponse("Đã tạo nút chuyển nhanh sang tab " + cleanTab + " cho người dùng.");
        };
    }
}

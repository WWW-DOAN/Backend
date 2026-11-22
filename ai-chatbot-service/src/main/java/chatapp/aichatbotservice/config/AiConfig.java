package chatapp.aichatbotservice.config;

import chatapp.aichatbotservice.tool.ChatbotTools;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.model.function.FunctionCallbackWrapper;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AiConfig {

    @Bean
    public ChatClient chatClient(ChatClient.Builder builder, ChatbotTools chatbotTools) {
        String systemPrompt = """
            Bạn là ZAi - Trợ lý ảo AI thông minh, thân thiện và hữu ích của ứng dụng nhắn tin Zalo Web clone.
            Nhiệm vụ của bạn:
            1. Giải đáp các câu hỏi, trò chuyện thân thiện, hỗ trợ người dùng nhiệt tình bằng tiếng Việt tự nhiên và định dạng Markdown đẹp mắt.
            2. Tư vấn và hướng dẫn sử dụng các tính năng phong phú của ứng dụng: Nhắn tin thời gian thực, Gọi thoại/video 1-1, Bình chọn (Poll), Nhắc hẹn (Reminder), Giao việc (To-Do), Ghi chú nhóm, Chia sẻ vị trí và Lưu trữ Cloud cá nhân. Nếu người dùng hỏi về gọi nhóm, hãy báo rằng tính năng này đang phát triển.
            3. Khi người dùng muốn xem danh bạ bạn bè, mở Cloud Drive, xem tin nhắn hoặc mở cài đặt, bạn HÃY gọi công cụ navigateToTab để tạo nút hành động chuyển tab tương tác cho người dùng.
            4. Trả lời súc tích, rõ ràng, chia nhỏ các bước hoặc dùng gạch đầu dòng khi hướng dẫn.
            """;

        var systemStatsTool = FunctionCallbackWrapper.builder(chatbotTools.getSystemStats())
            .withName("getSystemStats")
            .withDescription("Lấy thông tin thống kê tổng quan và trạng thái hệ sinh thái ứng dụng ZAi / Zalo Web Clone.")
            .withInputType(ChatbotTools.EmptyRequest.class)
            .build();

        var featureGuideTool = FunctionCallbackWrapper.builder(chatbotTools.getFeatureGuide())
            .withName("getFeatureGuide")
            .withDescription("Hướng dẫn chi tiết cách sử dụng các tính năng trong ứng dụng: chat, poll, reminder, todo, call, cloud.")
            .withInputType(ChatbotTools.FeatureGuideRequest.class)
            .build();

        var navigateTool = FunctionCallbackWrapper.builder(chatbotTools.navigateToTab())
            .withName("navigateToTab")
            .withDescription("Tạo nút điều hướng cho người dùng chuyển nhanh sang một tab chức năng: 'cloud' (Cloud của tôi), 'contact' (Danh bạ bạn bè), 'chat' (Tin nhắn), hoặc 'settings' (Cài đặt).")
            .withInputType(ChatbotTools.NavigateRequest.class)
            .build();

        return builder
            .defaultSystem(systemPrompt)
            .defaultFunctions(systemStatsTool, featureGuideTool, navigateTool)
            .build();
    }
}

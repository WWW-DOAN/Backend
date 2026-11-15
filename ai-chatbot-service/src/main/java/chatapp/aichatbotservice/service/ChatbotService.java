package chatapp.aichatbotservice.service;

import chatapp.aichatbotservice.dto.SendMessageResponse;
import chatapp.aichatbotservice.entity.ChatbotConversation;
import chatapp.aichatbotservice.entity.ChatbotMessage;
import chatapp.aichatbotservice.repository.ChatbotConversationRepository;
import chatapp.aichatbotservice.repository.ChatbotMessageRepository;
import chatapp.aichatbotservice.tool.ChatbotTools;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.Message;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.*;

@Slf4j
@Service
@RequiredArgsConstructor
public class ChatbotService {

    private final ChatbotConversationRepository conversationRepo;
    private final ChatbotMessageRepository messageRepo;
    private final ChatClient chatClient;
    private final ChatbotTools chatbotTools;

    public List<ChatbotConversation> listConversations(String userId) {
        return conversationRepo.findByUserIdOrderByUpdatedAtDesc(userId);
    }

    public ChatbotConversation createConversation(String userId, String title) {
        String convTitle = (title != null && !title.isBlank()) ? title : "Cuộc trò chuyện mới";
        ChatbotConversation conversation = ChatbotConversation.builder()
                .id(UUID.randomUUID().toString())
                .userId(userId)
                .title(convTitle)
                .build();
        return conversationRepo.save(conversation);
    }

    public ChatbotConversation getConversation(String userId, String conversationId) {
        return conversationRepo.findByIdAndUserId(conversationId, userId)
                .orElseThrow(() -> new IllegalArgumentException("Không tìm thấy cuộc trò chuyện"));
    }

    @Transactional
    public Map<String, Boolean> deleteConversation(String userId, String conversationId) {
        ChatbotConversation conversation = getConversation(userId, conversationId);
        messageRepo.deleteByConversationId(conversationId);
        conversationRepo.delete(conversation);
        return Map.of("deleted", true);
    }

    public List<ChatbotMessage> listMessages(String userId, String conversationId) {
        getConversation(userId, conversationId);
        return messageRepo.findByConversationIdOrderByCreatedAtAsc(conversationId);
    }

    @Transactional
    public SendMessageResponse sendMessage(String userId, String conversationId, String content) {
        ChatbotConversation conversation = getConversation(userId, conversationId);

        // 1. Lưu tin nhắn của user
        ChatbotMessage userMsg = ChatbotMessage.builder()
                .id(UUID.randomUUID().toString())
                .conversationId(conversationId)
                .role("user")
                .content(content)
                .build();
        userMsg = messageRepo.save(userMsg);

        // 2. Lấy lịch sử hội thoại gần nhất (tối đa 10 tin nhắn trước đó)
        List<ChatbotMessage> history = messageRepo.findByConversationIdOrderByCreatedAtAsc(conversationId);
        List<Message> springAiMessages = new ArrayList<>();

        int startIdx = Math.max(0, history.size() - 11);
        for (int i = startIdx; i < history.size() - 1; i++) {
            ChatbotMessage m = history.get(i);
            if ("user".equalsIgnoreCase(m.getRole())) {
                springAiMessages.add(new UserMessage(m.getContent()));
            } else if ("assistant".equalsIgnoreCase(m.getRole())) {
                springAiMessages.add(new AssistantMessage(m.getContent()));
            }
        }

        // 3. Gọi Spring AI ChatClient với Function Calling tự động
        String assistantReply;
        String actionMetadata = null;
        try {
            var promptSpec = chatClient.prompt();
            if (!springAiMessages.isEmpty()) {
                promptSpec = promptSpec.messages(springAiMessages);
            }

            assistantReply = promptSpec
                    .user(content)
                    .call()
                    .content();

            actionMetadata = chatbotTools.popLastActionMetadata();

            if (assistantReply == null || assistantReply.isBlank()) {
                assistantReply = "Tôi đã xử lý yêu cầu của bạn.";
            }
        } catch (Exception ex) {
            log.error("[Spring AI] Error invoking LLM model: {}", ex.getMessage(), ex);
            assistantReply = "Xin lỗi, hiện tại tôi đang gặp chút gián đoạn kết nối với mô hình AI. Bạn vui lòng thử lại sau giây lát nhé!";
        }

        // 4. Lưu tin nhắn phản hồi của Assistant
        ChatbotMessage assistantMsg = ChatbotMessage.builder()
                .id(UUID.randomUUID().toString())
                .conversationId(conversationId)
                .role("assistant")
                .content(assistantReply)
                .metadata(actionMetadata)
                .build();
        assistantMsg = messageRepo.save(assistantMsg);

        // 5. Tự động cập nhật tiêu đề cuộc trò chuyện nếu là tin nhắn đầu tiên
        long count = messageRepo.countByConversationId(conversationId);
        if (count <= 2) {
            String autoTitle = content.length() > 40 ? content.substring(0, 40) + "..." : content;
            conversation.setTitle(autoTitle);
            conversationRepo.save(conversation);
        }

        return SendMessageResponse.builder()
                .userMessage(userMsg)
                .assistantMessage(assistantMsg)
                .build();
    }

    public chatapp.aichatbotservice.dto.GroupAssistantResponse processGroupAssistant(
            chatapp.aichatbotservice.dto.GroupAssistantRequest request) {
        String rawPrompt = request.prompt() == null ? "" : request.prompt().trim();
        String senderName = (request.senderName() != null && !request.senderName().isBlank())
                ? request.senderName()
                : "Thành viên";

        // Xóa @ZAi / @Zai / @zai nếu còn sót lại trong prompt
        rawPrompt = rawPrompt.replaceAll("(?i)@zai", "").trim();

        boolean isSummary = isSummaryRequest(rawPrompt);
        String actionType = isSummary ? "SUMMARY" : (rawPrompt.isBlank() ? "GUIDE" : "ANSWER");

        StringBuilder contextBuilder = new StringBuilder();
        if (request.recentMessages() != null && !request.recentMessages().isEmpty()) {
            for (var msg : request.recentMessages()) {
                if (msg != null && msg.content() != null && !msg.content().isBlank()) {
                    String timeStr = msg.createdAt() != null ? "[" + msg.createdAt() + "] " : "";
                    String name = msg.senderName() != null ? msg.senderName() : "Thành viên";
                    contextBuilder.append(String.format("- %s%s: %s\n", timeStr, name, msg.content()));
                }
            }
        }

        if (contextBuilder.length() == 0) {
            contextBuilder.append("(Chưa có lịch sử tin nhắn trước đó trong nhóm)\n");
        }

        String systemInstruction;
        String userInstruction;

        if (rawPrompt.isBlank()) {
            return new chatapp.aichatbotservice.dto.GroupAssistantResponse(
                    true,
                    """
                    Chào bạn! Mình là **ZAi** – Trợ lý AI của nhóm. Mình có thể giúp gì cho các bạn hôm nay?
                    
                    👉 Bạn có thể gọi mình bất kỳ lúc nào:
                    * **📋 Tóm tắt đoạn chat:** `@ZAi tóm tắt đoạn chat gần đây`
                    * **📌 Tổng hợp công việc:** `@ZAi tóm tắt công việc và quyết định`
                    * **💡 Hỏi đáp & Tra cứu:** `@ZAi <câu hỏi của bạn>`
                    * **🛠️ Hỗ trợ nhóm:** Nhắc hẹn, tạo bình chọn, giải thích kỹ thuật hoặc tư vấn ý tưởng.
                    """,
                    "GUIDE"
            );
        }

        if (isSummary) {
            systemInstruction = """
                Bạn là ZAi - Trợ lý ảo AI thông minh và tận tâm của ứng dụng nhắn tin Zalo Web clone.
                Nhiệm vụ của bạn là đọc và TÓM TẮT cuộc trò chuyện trong nhóm chat một cách súc tích, chuyên nghiệp, chính xác và dễ đọc.
                
                Định dạng phản hồi bằng Markdown chuẩn:
                ### 📋 Tóm tắt nội dung chính
                (Tóm tắt vắn tắt các chủ đề hoặc vấn đề các thành viên đã thảo luận)
                
                ### 📌 Ý kiến & Quyết định quan trọng
                (Điểm lại các kết luận, thống nhất hoặc ý kiến đóng góp nổi bật giữa các thành viên)
                
                ### ✅ Việc cần làm & Phân công (Action Items)
                (Liệt kê các đầu việc, người nhận việc hoặc thời hạn hoàn thành nếu có. Nếu không có đầu việc cụ thể, ghi: "Không có phân công công việc cụ thể")
                """;

            userInstruction = String.format("""
                Thành viên %s vừa yêu cầu: "%s"
                
                Dưới đây là các tin nhắn gần nhất trong nhóm:
                ---
                %s
                ---
                Hãy tổng hợp và tạo bản tóm tắt cuộc trò chuyện trên thật mạch lạc và hữu ích.
                """, senderName, rawPrompt, contextBuilder);
        } else {
            systemInstruction = """
                Bạn là ZAi - Trợ lý ảo AI thông minh, thân thiện của ứng dụng nhắn tin Zalo Web clone đang tham gia vào nhóm chat.
                Nhiệm vụ của bạn là giải đáp thắc mắc, tư vấn hoặc hỗ trợ các thành viên trong nhóm một cách nhiệt tình, chính xác và súc tích bằng tiếng Việt tự nhiên và định dạng Markdown đẹp mắt.
                """;

            userInstruction = String.format("""
                Thành viên %s trong nhóm hỏi: "%s"
                
                Ngữ cảnh một số tin nhắn gần đây trong nhóm (tham khảo nếu câu hỏi có liên quan đến nội dung thảo luận):
                ---
                %s
                ---
                Hãy trả lời trực tiếp, rõ ràng và có ích cho cả nhóm.
                """, senderName, rawPrompt, contextBuilder);
        }

        String reply;
        try {
            reply = chatClient.prompt()
                    .system(systemInstruction)
                    .user(userInstruction)
                    .call()
                    .content();

            if (reply == null || reply.isBlank()) {
                reply = "ZAi đã nhận được yêu cầu nhưng chưa tạo được câu trả lời. Bạn vui lòng thử lại nhé!";
            }
        } catch (Exception ex) {
            log.error("[Spring AI GroupAssistant] Error: {}", ex.getMessage(), ex);
            reply = "Xin lỗi nhóm, ZAi đang gặp gián đoạn kết nối AI tạm thời. Các bạn vui lòng thử lại sau giây lát nhé!";
        }

        return new chatapp.aichatbotservice.dto.GroupAssistantResponse(true, reply, actionType);
    }

    private boolean isSummaryRequest(String prompt) {
        if (prompt == null || prompt.isBlank()) return false;
        String lower = prompt.toLowerCase();
        return lower.contains("tóm tắt") || lower.contains("tổng hợp") ||
               lower.contains("summary") || lower.contains("tổng kết") ||
               lower.contains("review") || lower.contains("điểm tin");
    }
}

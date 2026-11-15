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
}
